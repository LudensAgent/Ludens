import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  createAdapterModuleValidator,
  type GameAdapterHost,
} from "@ludensagent/composition/adapter-module";
import { createDirectorySpatialBlueprintStore } from "@ludensagent/composition/blueprint-directory-store";
import { createContinuationQueue, createQueueNextTool } from "@ludensagent/composition/continuation";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createPeerChatCoordinator } from "@ludensagent/composition/peer-chat";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import {
  createDeploymentLockedClosureValidator,
  DERIVED_SKILL_CONTRACT_REF,
} from "@ludensagent/composition/skills";
import {
  buildInstalledSkillResolver,
  collectCompactTypeAliases,
  createExecutionRepetitionTracker,
  createSessionRuntime,
  createSpatialDwellTracker,
  formatBaseSkillCatalog,
  formatCompactInputParams,
  hasActiveSpatialBlueprintWork,
  normalizeRunObservationIds,
  sequenceStepSignature,
  type CreateSessionRuntimeInput,
  type SessionObserverEvent,
  type SpatialDwellSample,
} from "@ludensagent/composition/session-runtime";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_MANIFEST,
  GRIDWORLD_SPATIAL_FRAME,
  GRIDWORLD_SPATIAL_SPACE,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";
import type {
  AdapterInputValidationRequest,
  BaseImplementationIdentity,
  SkillExecutionLifecycleEvent,
} from "@ludensagent/execution";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { ModelProvider } from "@ludensagent/core/providers";
import { createInMemoryExecutionJournal } from "@ludensagent/core/execution";
import {
  ProviderError,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from "@ludensagent/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";
import { buildBlueprintMetadata, type BlueprintDesignJobRecord, type L3SpatialEnvironmentIdentity } from "@ludensagent/core/extensions";
import {
  createAgendaStore,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  type ExtractedWorkspaceAnchorLocation,
  type WorkspaceRuntimeFacts,
} from "@ludensagent/core/context-state";
import type { ContextSignal } from "@ludensagent/core/context";
import type { WorldIngestionResult, WorldObservationBatch, WorldPropertyValue } from "@ludensagent/cognitive-resources/world";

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
const TEST_BLUEPRINT_DESIGN = {
  domainId: "gridworld.blueprint",
  representation: "voxel-3d",
  designPrompt: "Factual gridworld construction rules.",
} as const;
const withBlueprintModule = (
  module: CreateSessionRuntimeInput["module"]
): CreateSessionRuntimeInput["module"] => ({
  ...module,
  blueprintDesign: TEST_BLUEPRINT_DESIGN,
});

it("reports bounded dwell with local friction evidence from the trailing execution cluster", () => {
  const probe = { skillId: "world.inspect_box", readOnly: true, status: "completed" } as const;
  const place = { skillId: "block.place", readOnly: false, status: "failed" } as const;
  const craft = { skillId: "item.craft", readOnly: false, status: "completed" } as const;
  const budget = { ...place, reason: "edit_budget_exhausted" };
  const unknown = { ...place, status: "unknown" } as const;
  const probes = [probe, probe, probe, probe];
  const anchor = { id: "entry", label: "Portal rim", location: "(100,70,-268)", coord: [100, 70, -268] } as const;
  const now = 601_000;
  for (const [label, actions, overrides, expected] of [
    ["four probes and failed placement", [...probes, place], [], true],
    ["three probes and unconfirmed execution", [probe, probe, probe, craft, unknown], [], true],
    ["two hard failures", [craft, craft, place, craft, unknown], [], true],
    ["four probes and a bounded stop", [...probes, budget], [], true],
    ["three probes and bounded stops", [probe, probe, probe, budget, budget], [], false],
    ["three probes and one hard failure after expiry", [...probes, place], [{ at: 999 }], false],
    ["read-only probes interleaved with successful work", [...probes, craft], [], false],
    ["stationary crafting and smelting", [craft, craft, { ...craft, skillId: "item.smelt" }, craft, craft], [], false],
    ["cross-country movement", [...probes, place], [{ position: { x: 95, y: 68, z: -280 } }], false],
    ["space change", [...probes, place], [{ spaceId: "lower" }], false],
    ["construction", [...probes, place], [undefined, undefined, undefined, undefined, { insideActiveBlueprint: true }], false],
    ["blueprint sample interrupts a longer cluster", [...probes, place, probe], [undefined, undefined, undefined, undefined, { insideActiveBlueprint: true }], false],
    ["moving within the cluster", [...probes, place], [{ position: { x: 87, y: 66, z: -268 } }], true],
    ["fractional coordinates at the cluster boundary", [...probes, place], [{ position: { x: 87.2, y: 66.8, z: -268 } }], true],
  ] satisfies readonly [string, readonly Pick<SpatialDwellSample, "skillId" | "readOnly" | "status" | "reason">[], readonly (Partial<SpatialDwellSample> | undefined)[], boolean][]) {
    const tracker = createSpatialDwellTracker();
    actions.forEach((action, index) => tracker.record({
      ...action, at: index === 0 ? 1_000 : now - actions.length + index + 1,
      spaceId: "upper", position: { x: 95, y: 68, z: -268 }, ...overrides[index],
    }));
    const result = tracker.evaluate(now, [anchor]);
    assert.equal(result !== undefined, expected, label);
    if (label === "four probes and failed placement") {
      assert.equal(result?.signal.id, "session:spatial-dwell");
      assert.equal(result?.signal.kind, "observation");
      assert.equal(result?.signal.source, "spatial_dwell");
      assert.equal(result?.signal.createdAt, now);
      assert.match(result?.signal.summary ?? "", /5 samples.*horizontal span ≤0m.*y=68\.\.68.*1 hard failure.*4 read-only probes.*entry Portal rim @\(100,70,-268\), Δy=\+2.*siteBounds=\(94,66,-269\)\.\.\(101,73,-267\)/);
      assert.match(result?.signal.summary ?? "", /Optional if local terrain\/access is the bottleneck:.*blueprint__design.*setDetour.*context__agenda/);
      assert.match(result?.localAccessFrictionFact ?? "", /Local access friction fact:.*Δy=\+2.*siteBounds=/);
      assert.match(result!.signal.summary, /Single-column vertical stacking lifts one stance in place.*stepped 1-cell treads with clear overhead headroom\.$/);
      assert.doesNotMatch(tracker.evaluate(now)?.signal.summary ?? "", /Single-column vertical stacking/, "level ground without an anchor");
      assert.ok(result!.localAccessFrictionFact.length <= 300);
      const farther: ExtractedWorkspaceAnchorLocation = { ...anchor, id: "farther", coord: [104, 60, -268] };
      assert.match(tracker.evaluate(now, [farther, anchor])?.signal.summary ?? "", /entry Portal rim/);
      assert.match(tracker.evaluate(now, [farther])?.signal.summary ?? "", /Δy=-8.*siteBounds=\(94,66,-269\)\.\.\(96,71,-267\)/);
      assert.doesNotMatch(tracker.evaluate(now, [{ ...anchor, coord: [110, 70, -268] }])?.signal.summary ?? "", /Portal rim/);
      assert.equal(tracker.evaluate(now + 600_001), undefined);
    }
    if (label === "moving within the cluster") {
      assert.match(tracker.evaluate(now)!.signal.summary, /Single-column vertical stacking/, "two observed elevations without an anchor");
      assert.match(result?.signal.summary ?? "", /horizontal span ≤8m.*siteBounds=\(91,64,-269\)\.\.\(101,73,-267\)/);
    }
    if (label === "fractional coordinates at the cluster boundary") {
      assert.match(tracker.evaluate(now)?.signal.summary ?? "", /horizontal span ≤8m.*siteBounds=\(86,64,-269\)\.\.\(96,71,-267\)/);
    }
  }
  for (const [windowSize, expected] of [[4, false], [5, true]] as const) {
    const tracker = createSpatialDwellTracker(windowSize);
    [craft, ...probes, probe].forEach(action => tracker.record({ ...action, at: now, position: { x: 0, y: 0, z: 0 } }));
    assert.equal(tracker.evaluate(now) !== undefined, expected, String(windowSize));
  }
  const nonBlueprintTracker = createSpatialDwellTracker(12, { blueprintsEnabled: false });
  [...probes, place].forEach((action, index) => nonBlueprintTracker.record({
    ...action, at: now - 5 + index + 1, spaceId: "upper", position: { x: 95, y: 68, z: -268 },
    insideActiveBlueprint: true,
  }));
  const nonBpResult = nonBlueprintTracker.evaluate(now, [anchor]);
  assert.ok(nonBpResult !== undefined, "blueprintsEnabled=false still tracks dwell without blueprint exclusion");
  assert.doesNotMatch(nonBpResult.signal.summary, /blueprint__design|siteBounds|Single-column vertical stacking/);
  assert.match(nonBpResult.signal.summary, /Optional if local terrain\/access is the bottleneck: setDetour, context__agenda, or another route\/method\.$/);
  assert.doesNotMatch(nonBpResult.localAccessFrictionFact, /siteBounds/);
});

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

function modelProvider(firstToolCall?: ToolCall): ModelProvider {
  let calls = 0;
  return {
    id: "fake",
    async generate(): Promise<ModelResponse> {
      calls += 1;
      if (calls === 1) {
        return {
          finishReason: "tool_calls",
          toolCalls: [
            firstToolCall ?? {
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

function readRenderedHandoff(context: string | undefined): string | undefined {
  return context?.match(
    /\[signal:session\.last-run-handoff\] from runtime \(observation, current, source\)\n([\s\S]*?)(?=\n\n|\n<\/runtime_context>|$)/
  )?.[1];
}

function adapterPollingSession(input: CreateSessionRuntimeInput) {
  // Expose the actual handlers independent of progressive package selection.
  const { fast, deliberate } = input.profiles;
  return {
    ...input,
    toolPackages: { mode: "all" as const },
    profiles: {
      fast: {
        ...fast, maxModelCalls: 3,
        context: { ...fast.context, budget: { ...fast.context.budget, maxInputTokens: 64_000 } },
      },
      deliberate: { ...deliberate, maxModelCalls: 3 },
    },
  };
}

async function withRuntime(
  run: (input: CreateSessionRuntimeInput) => Promise<void>,
  world: typeof WORLD = WORLD
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-session-"));
  let storesRef: Awaited<ReturnType<typeof createDeploymentStores>> | undefined;
  const stores = await createDeploymentStores({
    dataDir,
    lockedClosureValidator: createDeploymentLockedClosureValidator({
      registry: () => storesRef!.registry,
      contracts: GRIDWORLD_CONTRACTS,
      namespaces: ["gridworld"],
    }),
  });
  storesRef = stores;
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

async function registerMoveStep(stores: CreateSessionRuntimeInput["stores"]) {
  const moveSkill = GRIDWORLD_BASE_SKILLS.find((entry) => entry.skillId === "grid.move_step");
  assert.ok(moveSkill);
  const definition = gridworldBaseDefinitionFor(moveSkill.skillId);
  const { ref } = await stores.registry.registerBase(
    {
      definition,
      providerRegistrationRevision: "r1",
      contract: definition.execution.contract,
      implementation: {
        bindingKey: moveSkill.bindingKey,
        implementationId: moveSkill.implementationId,
        implementationVersion: moveSkill.implementationVersion,
      },
      mutationId: "m-grid-move-step",
      expectedRevision: 0,
    },
    {
      actorId: "installer",
      source: "test",
      providerId: "gridworld-package",
      permissions: ["registry.read", "registry.base.register"],
      readableNamespaces: ["gridworld"],
    }
  );
  return ref;
}

describe("local access friction in model requests", () => {
  for (const scenario of ["portal pit", "default workspace store", "configured default workspace store", "cross-country", "crafting and smelting", "active construction", "stale position", "disconnected"] as const) {
    it(`observes ${scenario} without creating gameplay work`, async () => {
      await withRuntime(async (input) => {
        const base = GRIDWORLD_BASE_SKILLS[0];
        const definition = gridworldBaseDefinitionFor(base.skillId);
        const skills = new Map<string, SkillRef>();
        for (const skillId of ["world.inspect_box", "block.place", "item.craft", "item.smelt"]) {
          const { ref } = await input.stores.registry.registerBase({
            definition: { ...definition, skillId },
            providerRegistrationRevision: "r1", contract: definition.execution.contract,
            implementation: { bindingKey: base.bindingKey, implementationId: base.implementationId, implementationVersion: base.implementationVersion },
            mutationId: `dwell-${skillId}`, expectedRevision: 0,
          }, {
            actorId: "installer", source: "test", providerId: "gridworld-package",
            permissions: ["registry.read", "registry.base.register"], readableNamespaces: ["gridworld"],
          });
          skills.set(skillId, ref);
        }

        let now = 10_000;
        let ready = true;
        const space = "upper";
        let receive: ((batch: WorldObservationBatch) => void) | undefined;
        const host: GameAdapterHost = Object.create(input.host);
        host.readHealth = () => ({ state: ready ? "ready" : "disconnected", since: now });
        host.readEnvironmentIdentity = async () => ({
          ...(await input.host.readEnvironmentIdentity()), dimension: space,
          stateSnapshot: { selfSubject: { kind: "entity", id: "agent" }, fields: { position: "gridworld:position" } },
        });
        host.subscribeObservations = (listener) => {
          receive = listener;
          return () => { receive = undefined; };
        };
        const blueprints = createDirectorySpatialBlueprintStore(
          join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints")
        );
        if (scenario === "active construction") {
          const cells = [{ x: 99, y: 72, z: -268, expect: "panel" }];
          await blueprints.save({
            blueprintId: "panel", title: "Panel", spaceId: space, revision: 1, status: "in_progress",
            cells, ...buildBlueprintMetadata(cells), updatedAt: now,
          });
        }
        const workspaceStore = scenario === "default workspace store" || scenario === "configured default workspace store" ? undefined
          : createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence(), clock: () => now });
        const agendaStore = createAgendaStore({ clock: () => now });
        let createStageWithAnchor = workspaceStore === undefined;
        let context = "";
        const handle = await createSessionRuntime({
          ...input, module: withBlueprintModule(input.module), host, leaseManager: createLeaseManager(host), clock: () => now, lease: { ttlMs: 600_000 },
          stores: {
            ...input.stores,
            l4: {
              ...input.stores.l4,
              async start({ executionId }) {
                const failed = executionId.endsWith("_place");
                return {
                  kind: "accepted", executionId, revision: 1,
                  status: failed ? "failed" : "completed",
                  summary: failed ? "blocked: placement could not reach target" : "completed",
                };
              },
            },
          },
          ...(workspaceStore !== undefined ? {
            contextState: { enabled: true, workspace: { store: workspaceStore }, agenda: { store: agendaStore } },
          } : scenario === "configured default workspace store" ? {
            contextState: { enabled: true, workspace: { limits: { maxStageChecklistItems: 1 } } },
          } : {}),
          profiles: {
            ...input.profiles,
            fast: {
              ...input.profiles.fast,
              context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 } },
            },
          },
          model: {
            id: "observe-dwell",
            async generate(request) {
              context = request.messages.filter(message => message.role === "user").map(message => message.content ?? "").join("\n");
              if (createStageWithAnchor) {
                createStageWithAnchor = false;
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{
                    id: "create-dwell-stage", name: "context__workspace",
                    arguments: {
                      operation: "create", horizon: "stage", goal: "Verify local access",
                      checklist: ["Survey the approach"], activateFirst: true,
                      anchors: [{ label: "Portal rim", location: "upper: (100,70,-268)" }],
                    },
                  }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              return { finishReason: "stop", content: "Observed.", metadata: { providerId: "fake", model: request.model } };
            },
          },
        });
        const feed = new EventEmitter();
        const unsubscribe = handle.observer.subscribe(event => {
          if (["observation_ingested", "observation_ingest_failed", "observation_rejected"].includes(event.kind)) feed.emit("ingested", event);
        });
        const sessionId = handle.sessionId;
        try {
          const [agenda] = await agendaStore.add([{ text: "Read the route" }]);
          const project = await workspaceStore?.create({
            sessionId, horizon: "project", goal: "Survey gateway access", select: false,
            anchors: [
              { label: "Far marker", location: "upper: (150,70,-268)" },
              { label: "Portal rim", location: "upper: (100,70,-268)" },
            ],
          });
          const stage = project && await workspaceStore?.create({
            sessionId, horizon: "stage", parentWorkspaceId: project.workspaceId, agendaItemId: agenda!.id,
            goal: "Verify local access", checklist: ["Survey the approach"], activateFirst: true,
            anchors: [{ label: "Far approach", location: "upper: (122,68,-268)" }],
          });
          const workspaceList = await workspaceStore?.list(sessionId);
          const agendaList = await agendaStore.list();
          const blueprintList = await blueprints.list();
          const ingestPosition = async (x: number) => {
            now += 100;
            const address = { worldId: WORLD.worldId, generation: WORLD.generation };
            const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
            const ingested = once(feed, "ingested", { signal: AbortSignal.timeout(5_000) });
            assert.ok(receive);
            receive({ world, observations: [{
              observationId: `dwell-${now}`, kind: "assertion", world, origin: "observed",
              observedAt: now, recordedAt: now, source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now },
              evidenceRefs: [], subject: { ...address, kind: "entity", entityId: "agent" },
              property: { namespace: "gridworld", name: "position" },
              value: { type: "json", schemaId: "position-v1", value: { x, y: 68, z: -268 } },
            }] });
            const [event] = await ingested as [SessionObserverEvent];
            assert.equal(event.kind, "observation_ingested", JSON.stringify(event.payload));
            assert.deepEqual((event.payload as { result: WorldIngestionResult }).result.results.map(({ status }) => status), ["accepted"]);
          };
          const run = async () => {
            const result = await handle.runtime.run({ trigger: { type: "user_input", content: "Check local observations." } });
            assert.equal(result.status, "completed", result.endReason);
          };
          if (workspaceStore === undefined) {
            await run();
            assert.match(context, /Portal rim.*100,70,-268/);
          }
          await ingestPosition(95);
          if (scenario === "stale position") now += 120_001;
          if (scenario === "disconnected") ready = false;
          const actions = scenario === "crafting and smelting"
            ? ["item.craft", "item.smelt", "item.craft", "item.smelt", "item.craft"]
            : ["world.inspect_box", "world.inspect_box", "world.inspect_box", "world.inspect_box", "block.place"];
          assert.ok(handle.dispatchQueuedSkill);
          for (const [index, skillId] of actions.entries()) {
            if (scenario === "cross-country") await ingestPosition(55 + index * 10);
            if (scenario === "portal pit" && index === 0) {
              assert.ok(handle.standingOrderExecutor);
              const result = await handle.standingOrderExecutor({
                orderId: "dwell-probe", triggerIndex: 1, skill: skills.get(skillId)!, inputs: { target: "east" },
              });
              assert.ok(result.ok, JSON.stringify(result));
              continue;
            }
            const result = await handle.dispatchQueuedSkill({
              id: `dwell-${index}${skillId === "block.place" ? "_place" : ""}`,
              skill: skills.get(skillId)!, inputs: { target: "east" },
            });
            assert.ok(result.ok, JSON.stringify(result));
          }
          ready = true;
          await run();
          if (scenario === "portal pit" || workspaceStore === undefined) {
            assert.match(context, /\[signal:session:spatial-dwell\] from spatial_dwell \(observation, current, source\)\nLocal dwell: 5 samples.*4 read-only probes.*Portal rim @\(100,70,-268\), Δy=\+2.*siteBounds=\(94,66,-269\)\.\.\(101,73,-267\)/);
            assert.match(context, /\[state:summary\][^\n]*\n(?:[^\n]+\n)*?Local access friction fact:.*Δy=\+2/);
          } else {
            assert.doesNotMatch(context, /session:spatial-dwell|Local access friction fact/);
          }
          if (workspaceStore !== undefined && project) {
            assert.deepEqual(await workspaceStore.list(sessionId), workspaceList);
            assert.deepEqual(await workspaceStore.getActive(sessionId), stage);
            assert.deepEqual(await workspaceStore.get(sessionId, project.workspaceId), project);
          }
          assert.deepEqual(await agendaStore.list(), agendaList);
          assert.deepEqual(await blueprints.list(), blueprintList);
        } finally {
          unsubscribe();
          await handle.close();
        }
      });
    });
  }
});

const panelDesign = JSON.stringify({
  title: "Panel", cells: [[0, 0, 0, "panel", "assembly"]],
  route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
});

function panelDesignSession(input: CreateSessionRuntimeInput) {
  const fast = input.profiles.fast;
  return {
    ...input,
    module: withBlueprintModule(input.module),
    profiles: {
      ...input.profiles,
      fast: { ...fast, context: { ...fast.context, budget: { ...fast.context.budget, maxInputTokens: 40_000 } } },
    },
    model: modelProvider({
      id: "design-panel", name: "blueprint__design",
      arguments: {
        blueprintId: "panel", intent: "Design a panel",
        siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      },
    }),
  };
}

describe("createSessionRuntime", () => {
  it("allows one length retry per Run and persists only complete replies", async () => {
    await withRuntime(async (input) => {
      const requests: ModelRequest[] = [];
      const finishes = ["length", "stop", "length", "length"] as const;
      const handle = await createSessionRuntime({
        ...input,
        profiles: {
          fast: { ...input.profiles.fast, maxModelCalls: 3 },
          deliberate: { ...input.profiles.deliberate, maxModelCalls: 3 },
        },
        model: {
          id: "fake",
          async generate(request) {
            const finishReason = finishes[requests.length] ?? "stop";
            requests.push(request);
            return {
              finishReason,
              content: finishReason === "length" ? "partial reply" : "complete reply",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        for (const [question, endReason] of [
          ["first question", "final_response"],
          ["second question", "provider_error"],
        ] as const) {
          const run = await handle.runtime.run({
            trigger: { type: "user_input", content: question },
          });
          assert.equal(run.endReason, endReason, question);
          assert.equal(run.modelCallCount, 2, question);
        }
        const contents = requests.map(({ messages }) => messages.map(({ content }) => content ?? ""));
        assert.deepEqual(
          contents.map((messages) => messages.some((text) => text.includes("Previous response in this Run hit the output token limit"))),
          [false, true, false, true]
        );
        assert.deepEqual(contents[1].slice(0, -1), contents[0].slice(0, -1));
        assert.doesNotMatch(contents[2].join("\n"), /\[[^\]\n]*(?:retry|truncat)[^\]\n]*\] \(cleared/i);
        const transcript = await input.stores.sessionStorage.read((stores) =>
          stores.transcript.read(handle.sessionId)
        );
        assert.deepEqual(transcript.map(({ message }) => [message.role, message.content]), [
          ["user", "first question"],
          ["assistant", "complete reply"],
          ["user", "second question"],
        ]);
      } finally {
        await handle.close();
      }
    });
  });

  for (const adapterValidation of [true, false]) {
    it(`checks static skill inputs ${adapterValidation ? "with" : "without"} an adapter validator before any execution`, async (t) => {
      await withRuntime(async (input) => {
        const [{ skillId, bindingKey, implementationId, implementationVersion }] = GRIDWORLD_BASE_SKILLS;
        const definition = gridworldBaseDefinitionFor(skillId);
        const { ref } = await input.stores.registry.registerBase(
          {
            definition,
            providerRegistrationRevision: "r1",
            contract: definition.execution.contract,
            implementation: { bindingKey, implementationId, implementationVersion },
            mutationId: "register-static-input-test",
            expectedRevision: 0,
          },
          {
            actorId: "installer",
            source: "test",
            providerId: "gridworld-package",
            permissions: ["registry.read", "registry.base.register"],
            readableNamespaces: ["gridworld"],
          }
        );
        const check = t.mock.fn(async ({ inputs }: AdapterInputValidationRequest) => {
          switch (inputs.target) {
            case "interrupted":
              throw new Error("adapter validation interrupted");
            case "unspecified":
              return { valid: false, issues: [] };
            case "blocked":
              return { valid: false, issues: [{ path: "inputs.target", message: "blocked target" }] };
            default:
              return { valid: true, issues: [] };
          }
        });
        const start = t.mock.method(input.stores.l4, "start");
        const material = t.mock.method(input.stores.materialStore, "create");
        const reserve = t.mock.method(input.stores.journal, "reserve");
        let bindingAvailable = true;
        const handle = await createSessionRuntime({
          ...input,
          leaseManager: {
            ...input.leaseManager,
            acquire(binding) {
              const lease = input.leaseManager.acquire(binding);
              return {
                ...lease,
                skillAdapterPort: {
                  ...lease.skillAdapterPort,
                  getBaseImplementation: (identity) => bindingAvailable
                    ? lease.skillAdapterPort.getBaseImplementation(identity)
                    : Promise.resolve(null),
                  validateInputs: adapterValidation ? check : undefined,
                },
              };
            },
          },
        });
        try {
          assert.ok(handle.validateSkillInputs);
          for (const [label, skill, inputs, error] of [
            ["contract mismatch", ref, {}, /inputs\.target.*required/],
            ["adapter rejection", ref, { target: "blocked" }, adapterValidation ? /inputs\.target: blocked target/ : null],
            ["adapter rejection without details", ref, { target: "unspecified" }, adapterValidation ? /adapter rejected inputs for/ : null],
            ["accepted inputs", ref, { target: "east" }, null],
            ["missing definition", { ...ref, skillId: "unregistered" }, {}, null],
            ["unreadable definition", { ...ref, namespace: "private" }, {}, null],
            ["invalid pinned reference", { ...ref, version: "latest" }, {}, /exact identity is required/],
            ["validator exception", ref, { target: "interrupted" }, adapterValidation ? /adapter validation interrupted/ : null],
          ] as const) {
            const verdict = await handle.validateSkillInputs(skill, inputs);
            if (error === null) {
              assert.deepEqual(verdict, { ok: true }, label);
            } else {
              assert.ok(!verdict.ok, label);
              assert.match(verdict.message, error, label);
            }
          }
          bindingAvailable = false;
          const missing = await handle.validateSkillInputs(ref, {});
          assert.ok(!missing.ok, "the registered input contract is available without a live binding");
          assert.match(missing.message, /inputs\.target.*required/);
          const staticCheck = await handle.validateSkillInputs(ref, { target: "blocked" });
          if (adapterValidation) {
            assert.ok(!staticCheck.ok);
            assert.match(staticCheck.message, /inputs\.target: blocked target/);
          } else {
            assert.deepEqual(staticCheck, { ok: true });
          }
          const queued = await handle.validateQueuedSkill?.(ref, { target: "east" });
          assert.ok(queued && !queued.ok, "static checks must not cache availability for execution");
          assert.match(queued.message, /unavailable/);
          assert.deepEqual(
            check.mock.calls.map(({ arguments: [request] }) =>
              [request.implementation.bindingKey, request.inputs.target]
            ),
            adapterValidation ? [
              [bindingKey, "blocked"], [bindingKey, "unspecified"], [bindingKey, "east"],
              [bindingKey, "interrupted"], [bindingKey, "blocked"],
            ] : []
          );
          assert.equal(start.mock.callCount(), 0);
          assert.equal(material.mock.callCount(), 0);
          assert.equal(reserve.mock.callCount(), 0);
        } finally {
          await handle.close();
        }
      });
    });
  }

  it("defaults the background architect to high reasoning and honors explicit overrides", async () => {
    const low = { enabled: true, effort: "low" } as const;
    const high = { enabled: true, effort: "high" } as const;
    for (const [label, deliberate, blueprintReasoning, expected] of [
      ["unspecified profile reasoning", undefined, undefined, high],
      ["unspecified effort", { enabled: true }, undefined, high],
      ["low effort", low, undefined, high],
      ["medium effort", { enabled: true, effort: "medium" }, undefined, high],
      ["high effort", high, undefined, high],
      ["max effort", { enabled: true, effort: "max" }, undefined, high],
      ["disabled reasoning", { enabled: false }, undefined, { enabled: false }],
      ["explicit low effort", { enabled: false }, low, low],
      ["explicit high effort", low, high, high],
      ["explicit disable", { enabled: true, effort: "max" }, { enabled: false }, { enabled: false }],
    ] as const) {
      await withRuntime(async (input) => {
        const requests: ModelRequest["reasoning"][] = [];
        const jobs = new EventEmitter();
        const session = panelDesignSession(input);
        const handle = await createSessionRuntime({
          ...session,
          profiles: {
            ...session.profiles,
            deliberate: { ...input.profiles.deliberate, reasoning: deliberate },
          },
          blueprintReasoning,
          onBlueprintDesignCompleted: job => jobs.emit("completed", job),
          blueprintModel: {
            id: "test-architect",
            async generate(request) {
              requests.push(request.reasoning);
              return {
                finishReason: "stop",
                content: panelDesign,
                metadata: { providerId: "test-architect", model: request.model },
              };
            },
          },
        });
        try {
          const [[job], run] = await Promise.all([
            once(jobs, "completed", { signal: AbortSignal.timeout(5_000) }),
            handle.runtime.run({ trigger: { type: "user_input", content: "Design a panel." } }),
          ]);
          const transcript = await input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
          const result = transcript.find(({ message }) => message.toolCallId === "design-panel")?.message;
          assert.equal(result?.metadata?.toolResultStatus, "completed", `${label}: ${result?.content ?? run.endReason}`);
          assert.equal(job.status, "completed", `${label}: ${job.errorMessage}`);
          assert.deepEqual(requests, [expected], label);
        } finally {
          await handle.close();
        }
      });
    }
  });

  for (const [outcome, error, errorCode] of [
    ["completed", undefined, undefined],
    ["failed", new Error(`Invalid design: ${"long detail ".repeat(75)}`), "subagent_exception"],
    ["failed", new ProviderError({ code: "timeout", message: "Model request timed out" }), "design_timeout"],
    ["disconnected", new Error("Connection closed"), "provider_disconnected"],
  ] as const) {
    it(`finishes the calling turn while blueprint design is running and wakes the session on ${errorCode ?? outcome}`, async () => {
      await withRuntime(async (input) => {
        const events = new EventEmitter();
        const release = once(events, "release");
        const notifications: BlueprintDesignJobRecord[] = [];
        const session = panelDesignSession(input);
        let now = 1_000;
        let context = "";
        const handle = await createSessionRuntime({
          ...session,
          clock: () => now,
          lease: { ttlMs: 2_000_000 },
          model: {
            ...session.model,
            generate(request, signal) {
              context = request.messages.filter(({ content }) => content?.startsWith("<runtime_context>")).map(({ content }) => content).join("\n");
              return session.model.generate(request, signal);
            },
          },
          blueprintModel: {
            id: "gated-architect",
            async generate(request) {
              await release;
              if (error) throw error;
              return {
                finishReason: "stop",
                content: panelDesign,
                metadata: { providerId: "gated-architect", model: request.model },
              };
            },
          },
          onBlueprintDesignCompleted(job) {
            notifications.push(job);
            if (outcome === "disconnected") return Promise.reject(new Error("Async observer failed"));
            throw new Error("External observer failed");
          },
        });
        const transcript = () => input.stores.sessionStorage.read(stores => stores.transcript.read(handle.sessionId));
        const unsubscribe = handle.observer.subscribe(event => {
          if (event.kind === "wakeup_run_finished") events.emit("woke");
        });
        try {
          const run = await handle.runtime.run({ trigger: { type: "user_input", content: "Design a panel." } });
          assert.equal(run.status, "completed", run.endReason);
          const launch = (await transcript()).find(entry => entry.message.toolCallId === "design-panel")?.message;
          assert.equal(launch?.metadata?.toolResultStatus, "completed", launch?.content);
          const { jobId, status, designed } = JSON.parse(launch!.content!);
          assert.equal(status, "running");
          assert.equal(designed, false);
          assert.equal(notifications.length, 0);
          const wakeup = once(events, "woke", { signal: AbortSignal.timeout(5_000) });
          events.emit("release");
          await wakeup;
          assert.deepEqual(notifications.map(job => [job.jobId, job.status]), [[jobId, outcome]]);
          const observations = (await transcript()).filter(({ message }) => message.metadata?.source === "event");
          assert.equal(observations.length, 1);
          const notice = observations[0]!.message;
          assert.deepEqual(notice.metadata?.contextRefs, [`blueprint_design:${jobId}:1`]);
          assert.equal(notice.metadata?.sessionId, handle.sessionId);
          assert.match(notice.content!, /source: composition:blueprint_design \| game: gridworld \| category: cognition/);
          const eventType = outcome === "completed" ? "completed" : "failed";
          assert.ok(notice.content!.includes(`type: ludens.blueprint_design.${eventType} | urgency: normal`));
          const summary = notice.content!.split("\n").find(line => line.startsWith("summary: "))!.slice(9).split(" | payload=")[0]!;
          assert.ok(summary.length <= 500, summary);
          assert.ok(summary.includes(jobId) && summary.includes("panel"), summary);
          if (outcome === "completed") {
            assert.match(summary, /rev=1.*cells=1.*phases=1.*nextPhase=assembly/);
            assert.match(summary, /Blueprint saved; call blueprint__plan\(\{ operation: "next_batch", blueprintId \}\)/);
          } else {
            assert.ok(summary.includes(`status=${outcome}`) && summary.includes(`errorCode=${errorCode}`), summary);
            assert.match(summary, /stage=generating/);
            assert.ok(summary.includes(error.message.slice(0, 16)), summary);
            assert.ok(summary.endsWith(errorCode === "design_timeout"
              ? 'Generation timed out (model latency or dense/sloped site volume); inspect via blueprint__design({ operation: "status", jobId }) before retrying or simplifying siteBounds/intent.'
              : 'Inspect via blueprint__design({ operation: "status", jobId }) before retrying with adjusted siteBounds/constraints.'), summary);
            assert.match(summary, /blueprint__design\(\{ operation: "status", jobId \}\).*before retrying/);
            assert.match(context, /\[signal:blueprint:design_jobs\]/);
            now += 1_800_001;
            const followup = await handle.runtime.run({ trigger: { type: "user_input", content: "Inspect the current state." } });
            assert.equal(followup.status, "completed", followup.endReason);
            assert.doesNotMatch(context, /\[signal:blueprint:design_jobs\] from/);
          }
          assert.equal(handle.observer.history().filter(event => event.kind === "wakeup_run_accepted").length, 1);
        } finally {
          events.emit("release");
          unsubscribe();
          await handle.close();
        }
      });
    });
  }

  it("aborts in-flight designs on cancellation or close and suppresses wakeups for both", async () => {
    for (const operation of ["cancel", "close"] as const) {
      await withRuntime(async (input) => {
        const session = panelDesignSession(input);
        const events = new EventEmitter();
        const release = once(events, "release");
        const terminal: string[] = [];
        let mind = session.model;
        let workerSignal: AbortSignal | undefined;
        const handle = await createSessionRuntime({
          ...session,
          model: { id: mind.id, generate: (request, signal) => mind.generate(request, signal) },
          blueprintModel: {
            id: "stalled",
            async generate(request, signal) {
              workerSignal = signal;
              events.emit("started");
              await release;
              return { finishReason: "stop", content: panelDesign, metadata: { providerId: "stalled", model: request.model } };
            },
          },
          onBlueprintDesignCompleted: job => terminal.push(job.status),
        });
        try {
          await Promise.all([
            once(events, "started", { signal: AbortSignal.timeout(5_000) }),
            handle.runtime.run({ trigger: { type: "user_input", content: "Design a panel." } }),
          ]);
          assert.equal(workerSignal?.aborted, false, operation);
          if (operation === "cancel") {
            mind = modelProvider({ id: "cancel-panel", name: "blueprint__design", arguments: { operation, blueprintId: "panel" } });
            await handle.runtime.run({ trigger: { type: "user_input", content: "Cancel that design." } });
            assert.deepEqual(terminal, ["cancelled"]);
            assert.equal(await handle.runtime.getPendingEventCount(handle.sessionId), 0);
          }
        } finally {
          await handle.close();
          events.emit("release");
        }
        assert.equal(workerSignal?.aborted, true, operation);
        assert.deepEqual(terminal, operation === "close" ? [] : ["cancelled"]);
        assert.equal(handle.observer.history().some(event => event.kind === "wakeup_run_accepted"), false, operation);
      });
    }
  });

  for (const [label, reasoning, expectedEffort] of [
    ["deliberate reasoning is disabled", { enabled: false }, "high"],
    ["deliberate reasoning uses medium effort", { enabled: true, effort: "medium" }, "high"],
    ["deliberate reasoning has no explicit effort", { enabled: true }, "high"],
    ["deliberate reasoning is unspecified", undefined, "high"],
  ] as const) {
    it(`skill__author requests ${expectedEffort} reasoning when ${label}`, async () => {
      await withRuntime(async (input) => {
        const authorReasoning: ModelRequest["reasoning"][] = [];
        const authorJobs = new EventEmitter();
        const handle = await createSessionRuntime({
          ...input,
          profiles: {
            ...input.profiles,
            deliberate: { ...input.profiles.deliberate, reasoning },
          },
          model: modelProvider({
            id: "start-author",
            name: "skill__author",
            arguments: { mode: "derive", intent: "Derive a skill from available capabilities." },
          }),
          blueprintModel: {
            id: "author",
            async generate(request) {
              authorReasoning.push(request.reasoning);
              const toolCall = authorReasoning.length === 1
                ? { id: "list-skills", name: "capability__list", arguments: {} }
                : {
                    id: "finish",
                    name: "author__finish",
                    arguments: { status: "cannot_complete", summary: "No base skills are registered." },
                  };
              return {
                finishReason: "tool_calls",
                toolCalls: [toolCall],
                metadata: { providerId: "author", model: request.model },
              };
            },
          },
          onSkillAuthorCompleted: () => authorJobs.emit("completed"),
        });
        try {
          await Promise.all([
            once(authorJobs, "completed", { signal: AbortSignal.timeout(5_000) }),
            handle.runtime.run({ trigger: { type: "user_input", content: "Author a skill." } }),
          ]);
          const expected = { enabled: true, effort: expectedEffort };
          assert.deepEqual(authorReasoning, [expected, expected]);
        } finally {
          await handle.close();
        }
      });
    });
  }

  for (const [label, active, observedAt, slots, expectReflexes, expectStorage] of [
    ["active orders outrank older observations", true, 999, 2, true, false],
    ["newer observations outrank active orders", true, 1_001, 2, false, true],
    ["a dated observation outranks the empty summary", false, 1, 2, false, true],
    ["the empty summary fills a spare slot", false, 1, 3, true, true],
  ] as const) {
    it(label, async () => {
      await withRuntime(async (input) => {
        const order = { id: "a", eventType: "alarm", skill: { skillId: "inspect" }, expiresAt: 10_000, maxTriggers: 8, triggerCount: 3 };
        const orders = active ? [
          { ...order, preemptedCount: 3 },
          { ...order, id: "b", eventType: "arrival", expiresAt: 2_521_000, triggerCount: 0, maxTriggers: 20 },
          { ...order, id: "c", eventType: "change", expiresAt: 5_401_000, preemptedCount: 0 },
          { ...order, id: "d", eventType: "steady", expiresAt: 7_201_000 },
          { ...order, id: "e", eventType: "extra", expiresAt: 86_401_000 },
          { ...order, expiresAt: 1_000, preemptedCount: 7 },
        ] : [];
        let context = "";
        const { fast } = input.profiles;
        const handle = await createSessionRuntime({
          ...input,
          profiles: { ...input.profiles, fast: { ...fast, context: { ...fast.context, maxDynamicEntries: slots } } },
          additionalTools: [{
            name: "reflex__list", description: "List standing orders", parameters: { type: "object" },
            category: "information", executionMode: "immediate", sideEffect: "none", availability: "available", version: "1", permissions: [],
            async handler() { return { status: "completed", content: JSON.stringify({ orders }) }; },
          }],
          model: { id: "probe", async generate(request) {
            context = request.messages.filter(message => message.role === "user").map(message => message.content).join("\n");
            return { finishReason: "stop", content: "observed", metadata: { providerId: "probe", model: request.model } };
          } },
        });
        try {
          await handle.runtime.run({
            trigger: { type: "user_input", content: "Inspect standing orders and storage" },
            signals: [{ id: "storage-probe", kind: "observation", source: "storage", summary: "Observed contents.", createdAt: observedAt }],
          });
          assert.equal(context.includes("[signal:storage-probe]"), expectStorage, context);
          assert.equal(context.includes("[signal:session:reflexes]"), expectReflexes, context);
          if (expectReflexes && active) {
            assert.match(
              context,
              /\[signal:session:reflexes\][\s\S]*5 active\): a: alarm->inspect \(remaining=5\/8, ttl=9s, preempted=3\); b: arrival->inspect \(remaining=20\/20, ttl=42m\); c: change->inspect \(remaining=5\/8, ttl=1h30m\); d: steady->inspect \(remaining=5\/8, ttl=2h\) \(\+1 more\)/
            );
            assert.doesNotMatch(context, /preempted=[07]|extra->inspect/);
          } else if (expectReflexes) {
            assert.match(context, /Standing reflexes: none active \(use reflex__design to describe event-triggered reactive routines when needed\)\./);
          }
        } finally {
          await handle.close();
        }
      });
    });
  }

  it("surfaces standing-order IDs in the runtime tail, preserves cache on single-order reflex__list, and refreshes immediately on reflex__clear", async () => {
    await withRuntime(async (input) => {
      const { createReflexStore, createReflexTools } = await import("@ludensagent/composition/reflex");
      const reflexDir = await mkdtemp(join(tmpdir(), "ludens-reflex-tail-"));
      try {
        const now = 2_000;
        const store = createReflexStore({ dataDir: reflexDir, clock: () => now });
        const skill = {
          namespace: "gridworld",
          skillId: "grid.move_step",
          version: "1.0.0",
          contentHash: "sha256:abc",
        };
        await store.create(
          "tail-session",
          {
            id: "ord_alpha",
            eventType: "player.hurt",
            conditions: [],
            skill,
            inputs: { target: "east" },
            note: "Guard on hurt",
            createdAt: 1_000,
            expiresAt: 62_000,
            maxTriggers: 5,
            cooldownSeconds: 2,
            triggerCount: 1,
            preemptedCount: 2,
          },
          "agent_tool"
        );
        await store.create(
          "tail-session",
          {
            id: "ord_beta",
            eventType: "world.hazard",
            conditions: [],
            skill,
            inputs: { target: "west" },
            createdAt: 1_500,
            expiresAt: 122_000,
            maxTriggers: 4,
            cooldownSeconds: 2,
            triggerCount: 0,
          },
          "agent_tool"
        );
        await store.create(
          "tail-session",
          {
            id: "ord_expired",
            eventType: "player.hurt",
            conditions: [],
            skill,
            inputs: { target: "north" },
            createdAt: 500,
            expiresAt: 1_000,
            maxTriggers: 2,
            cooldownSeconds: 1,
            triggerCount: 0,
          },
          "agent_tool"
        );

        const { createToolAccessPolicy, DEFAULT_ALLOWED_TOOLS } = await import(
          "@ludensagent/composition/access-policy"
        );
        const contexts: string[] = [];
        const toolResults: string[] = [];
        let step = 0;
        const handle = await createSessionRuntime({
          ...input,
          clock: () => now,
          profiles: {
            ...input.profiles,
            fast: { ...input.profiles.fast, maxModelCalls: 4 },
            deliberate: { ...input.profiles.deliberate, maxModelCalls: 4 },
          },
          accessPolicy: createToolAccessPolicy({
            allowedTools: [...DEFAULT_ALLOWED_TOOLS, "reflex__list", "reflex__clear"],
          }),
          additionalToolPackages: [
            {
              manifest: {
                id: "reflex",
                version: "1.0.0",
                title: "Standing responses",
                description: "List and clear standing responses.",
                toolNames: ["reflex__list", "reflex__clear"],
                quickGuide: "List and clear standing responses.",
                documents: [],
              },
              documents: [],
            },
          ],
          additionalPreloadedPackageIds: ["reflex"],
          additionalTools: [...createReflexTools({ store, sessionKey: "tail-session", clock: () => now })],
          model: {
            id: "probe",
            async generate(request) {
              contexts.push(
                request.messages
                  .filter((message) => message.role === "user")
                  .map((message) => message.content)
                  .join("\n")
              );
              const lastTool = [...request.messages].reverse().find((message) => message.role === "tool");
              if (typeof lastTool?.content === "string") {
                toolResults.push(lastTool.content);
              }
              step += 1;
              if (step === 1) {
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "tc-1", name: "reflex__list", arguments: { orderId: "ord_alpha" } }],
                  metadata: { providerId: "probe", model: request.model },
                };
              }
              if (step === 2) {
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "tc-2", name: "reflex__clear", arguments: { all: true } }],
                  metadata: { providerId: "probe", model: request.model },
                };
              }
              return {
                finishReason: "stop",
                content: "cleared",
                metadata: { providerId: "probe", model: request.model },
              };
            },
          },
        });
        try {
          await handle.runtime.run({
            trigger: { type: "user_input", content: "Inspect and clear standing reflexes" },
          });
          assert.equal(contexts.length, 3);
          assert.equal(toolResults.length, 2);
          assert.equal(JSON.parse(toolResults[0]!).order.id, "ord_alpha");
          assert.deepEqual(JSON.parse(toolResults[1]!), {
            removed: true,
            removedCount: 2,
            removedIds: ["ord_alpha", "ord_beta"],
          });
          assert.match(
            contexts[0]!,
            /Standing reflexes \(2 active\): ord_alpha: player\.hurt->grid\.move_step \[Guard on hurt\] \(remaining=4\/5, ttl=1m, preempted=2\); ord_beta: world\.hazard->grid\.move_step \(remaining=4\/4, ttl=2m\)/
          );
          assert.doesNotMatch(contexts[0]!, /ord_expired/);
          // Single-order reflex__list({ orderId }) must NOT overwrite cachedReflexOrders with a single item.
          assert.match(contexts[1]!, /Standing reflexes \(2 active\): ord_alpha:[\s\S]*ord_beta:/);
          // After reflex__clear({ all: true }), cache refreshes immediately and expired history stays in store.
          assert.match(contexts[2]!, /Standing reflexes: none active/);
          assert.deepEqual((await store.list("tail-session")).map((entry) => entry.id), ["ord_expired"]);
        } finally {
          await handle.close();
        }
      } finally {
        await rm(reflexDir, { recursive: true, force: true });
      }
    });
  });

  it("surfaces recently expired standing reflexes factually when none are active without ticking counters or auto-renewal", async () => {
    await withRuntime(async (input) => {
      const { createReflexStore, createReflexTools } = await import("@ludensagent/composition/reflex");
      const reflexDir = await mkdtemp(join(tmpdir(), "ludens-reflex-expired-tail-"));
      try {
        const now = 20_000_000;
        const store = createReflexStore({ dataDir: reflexDir, clock: () => now });
        const skill = {
          namespace: "gridworld",
          skillId: "grid.move_step",
          version: "1.0.0",
          contentHash: "sha256:abc",
        };
        // Recently expired by trigger cap (5m ago).
        await store.create(
          "expired-tail-session",
          {
            id: "ord_exhausted",
            eventType: "entity.approached",
            conditions: [],
            skill,
            inputs: { target: "south" },
            note: "Retreat on approach",
            createdAt: now - 20 * 60_000,
            expiresAt: now + 40 * 60_000,
            maxTriggers: 25,
            cooldownSeconds: 3,
            triggerCount: 25,
            lastTriggeredAt: now - 5 * 60_000,
          },
          "agent_tool"
        );
        // Recently expired by TTL (10m ago).
        await store.create(
          "expired-tail-session",
          {
            id: "ord_ttl",
            eventType: "player.hurt",
            conditions: [],
            skill,
            inputs: { target: "north" },
            createdAt: now - 70 * 60_000,
            expiresAt: now - 10 * 60_000,
            maxTriggers: 10,
            cooldownSeconds: 3,
            triggerCount: 2,
          },
          "agent_tool"
        );
        // Stale expired order (> 30m ago) must be omitted.
        await store.create(
          "expired-tail-session",
          {
            id: "ord_ancient",
            eventType: "world.hazard",
            conditions: [],
            skill,
            inputs: { target: "west" },
            createdAt: now - 120 * 60_000,
            expiresAt: now - 45 * 60_000,
            maxTriggers: 5,
            cooldownSeconds: 3,
            triggerCount: 0,
          },
          "agent_tool"
        );

        const { createToolAccessPolicy, DEFAULT_ALLOWED_TOOLS } = await import(
          "@ludensagent/composition/access-policy"
        );
        const contexts: string[] = [];
        let step = 0;
        const handle = await createSessionRuntime({
          ...input,
          clock: () => now,
          profiles: {
            ...input.profiles,
            fast: {
              ...input.profiles.fast,
              maxModelCalls: 3,
              context: {
                ...input.profiles.fast.context,
                budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 },
              },
            },
            deliberate: {
              ...input.profiles.deliberate,
              maxModelCalls: 3,
              context: {
                ...input.profiles.deliberate.context,
                budget: { ...input.profiles.deliberate.context.budget, maxInputTokens: 32_000 },
              },
            },
          },
          accessPolicy: createToolAccessPolicy({
            allowedTools: [...DEFAULT_ALLOWED_TOOLS, "reflex__list", "reflex__clear"],
          }),
          additionalToolPackages: [
            {
              manifest: {
                id: "reflex",
                version: "1.0.0",
                title: "Standing responses",
                description: "List and clear standing responses.",
                toolNames: ["reflex__list", "reflex__clear"],
                quickGuide: "List and clear standing responses.",
                documents: [],
              },
              documents: [],
            },
          ],
          additionalPreloadedPackageIds: ["reflex"],
          additionalTools: [...createReflexTools({ store, sessionKey: "expired-tail-session", clock: () => now })],
          model: {
            id: "probe",
            async generate(request) {
              contexts.push(
                request.messages
                  .filter((message) => message.role === "user")
                  .map((message) => message.content)
                  .join("\n")
              );
              step += 1;
              if (step === 1) {
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "tc-1", name: "reflex__list", arguments: {} }],
                  metadata: { providerId: "probe", model: request.model },
                };
              }
              return {
                finishReason: "stop",
                content: "noted",
                metadata: { providerId: "probe", model: request.model },
              };
            },
          },
        });
        try {
          await handle.runtime.run({
            trigger: { type: "user_input", content: "Check reflex status" },
          });
          assert.equal(contexts.length, 2);
          const expectedPattern =
            /Standing reflexes: none active \(use reflex__design to describe event-triggered reactive routines when needed\)\. Recently expired: ord_exhausted \(entity\.approached->grid\.move_step \[Retreat on approach\], reason=maxTriggers\); ord_ttl \(player\.hurt->grid\.move_step, reason=expiresAt\)\./;
          assert.match(contexts[0]!, expectedPattern);
          // Active-only reflex__list({}) must preserve cached recently expired orders for the tail.
          assert.match(contexts[1]!, expectedPattern);
          assert.doesNotMatch(contexts[0]!, /ord_ancient/);
          assert.doesNotMatch(contexts[1]!, /ord_ancient/);
          // Negative autonomy check: surfacing expired reflexes must never auto-renew or mutate the store.
          const persisted = await store.list("expired-tail-session");
          assert.deepEqual(
            persisted.map((order) => order.id).sort(),
            ["ord_ancient", "ord_exhausted", "ord_ttl"]
          );
        } finally {
          await handle.close();
        }
      } finally {
        await rm(reflexDir, { recursive: true, force: true });
      }
    });
  });

  it("delivers candidate reminders from learning triage to the main model", async () => {
    await withRuntime(async (input) => {
      const received: string[] = [];
      const handle = await createSessionRuntime({ ...input, model: {
        id: "fake",
        async generate(request) {
          received.push(request.messages.filter((m) => m.content?.includes("<runtime_context>")).map((m) => m.content).join("\n"));
          return { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: request.model } };
        },
      } });
      try {
        assert.ok(handle.learningTriageTools?.onMainAgentSignal);
        handle.learningTriageTools.onMainAgentSignal({ id: "learning:trial", kind: "event", source: "learning_opportunity", summary: "Untried sample.scan@2", createdAt: 1_000 });
        await handle.runtime.run({ trigger: { type: "user_input", content: "observe" } });
        assert.match(received[0], /Untried sample\.scan@2/);
      } finally {
        await handle.close();
      }
    });
  });

  it("keeps routine wakeups queued only during mutating continuations", async (t) => {
    const cases = [
      ["urgent", [
        ["high_event", "queued-write", "high"],
        ["critical_event", "queued-write", "critical"],
        ["execution_important_event", "queued-write", "normal", true],
      ]],
      ["terminal", [
        ["execution_completed", "queued-write", "normal", true],
        ["execution_failed", "queued-write", "normal", true],
        ["execution_cancelled", "queued-write", "normal", true],
      ]],
      ["available", [
        ["read_event", "queued-read", "normal"],
        ["idle_event", undefined, "normal"],
      ]],
    ] as const;
    for (const [label, immediate] of cases) await t.test(label, () => withRuntime(async (input) => {
      let active: string | undefined = "queued-write";
      const prompts: string[] = [];
      const events = new EventEmitter();
      const handle = await createSessionRuntime({
        ...input,
        wakeupRateLimit: { windowMs: 60_000, maxWakeups: label === "available" ? 3 : 1 },
        getActiveContinuation: () => active ? { executionId: active, skillLabel: "sample" } : null,
        reasoning: { ...input.reasoning, isReadOnlyExecution: id => id === "queued-read" },
        model: {
          id: "fake",
          async generate(request) {
            prompts.push(request.messages.map(m => m.content).join("\n"));
            return { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      const unsubscribe = handle.observer.subscribe(({ kind }) => {
        if (kind === "wakeup_run_finished") events.emit("finished");
      });
      const publish = (id: string, urgency: "low" | "normal" | "high" | "critical", notice = false) =>
        handle.runtime.publishEvent({ signal: {
          id, sessionId: handle.sessionId, gameId: input.environment.gameId,
          source: notice ? "execution" : "samples", category: notice ? "execution" : "world",
          type: id, urgency, handlingHint: "fast_wakeup", summary: `received ${id}`,
          timestamp: 1_000, payload: notice ? { executionId: active } : {},
        } });
      try {
        for (const urgency of ["normal", "low"] as const) {
          const result = await publish(`routine_${urgency}`, urgency);
          assert.equal(result.decision?.deferred, true, urgency);
          assert.equal(result.wakeup, undefined);
        }
        assert.equal(await handle.runtime.getPendingEventCount(handle.sessionId), 2);
        assert.equal(prompts.length, 0);
        active = undefined;
        const drained = once(events, "finished", { signal: AbortSignal.timeout(5_000) });
        assert.equal((await handle.runtime.processPendingEvents(handle.sessionId)).wakeup?.started, true);
        await drained;
        assert.match(prompts[0]!, /received routine_normal/);
        assert.match(prompts[0]!, /received routine_low/);
        assert.equal(await handle.runtime.getPendingEventCount(handle.sessionId), 0);
        for (const [id, execution, urgency, notice] of immediate) {
          active = execution;
          const finished = once(events, "finished", { signal: AbortSignal.timeout(5_000) });
          const result = await publish(id, urgency, notice);
          assert.equal(result.wakeup?.started, true, `${id}: ${result.decision?.reason}`);
          await finished;
          assert.ok(prompts.at(-1)?.includes(`received ${id}`), id);
        }
      } finally {
        unsubscribe();
        await handle.close();
      }
    }));
  });

  it("shows an in-flight continuation only while it is active", async () => {
    await withRuntime(async (input) => {
      const tails: string[] = [];
      let running = false;
      const handle = await createSessionRuntime({
        ...input,
        getActiveContinuation: () => running
          ? { executionId: "queued-47", skillLabel: "sample/observe@1" }
          : null,
        model: {
          id: "fake",
          async generate(request) {
            tails.push(request.messages
              .filter((m) => m.content?.includes("<runtime_context>"))
              .map((m) => m.content).join("\n"));
            return { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      try {
        for (const active of [true, false]) {
          running = active;
          await handle.runtime.run({ trigger: { type: "user_input", content: "observe" } });
        }
        assert.match(tails[0]!, /session\.in-flight-execution[^]*queued-47[^]*sample\/observe@1[^]*Mutating skill__execute and skill__sequence calls are busy until completion\. Read-only Skills remain available\./);
        assert.doesNotMatch(tails[1]!, /session\.in-flight-execution/);
      } finally {
        await handle.close();
      }
    });
  });

  it("forwards L4 unknown execution events to queuedExecutionResults and standingOrderResults", async () => {
    await withRuntime(async (input) => {
      let l4Listener: ((event: {
        type: string;
        executionId: string;
        status: string;
        summary: string;
        occurredAt: number;
        revision: number;
      }) => void) | undefined;
      const baseSubscribe = input.stores.l4.subscribe.bind(input.stores.l4);
      const handle = await createSessionRuntime({
        ...input,
        stores: {
          ...input.stores,
          l4: {
            ...input.stores.l4,
            subscribe(listener) {
              const unsubscribe = baseSubscribe(listener);
              l4Listener = listener as typeof l4Listener;
              return unsubscribe;
            },
          },
        },
      });
      try {
        const queuedEvents: Array<{ executionId: string; status: string }> = [];
        const standingEvents: Array<{ executionId: string; status: string }> = [];
        handle.queuedExecutionResults?.subscribe((event) => {
          queuedEvents.push({ executionId: event.executionId, status: event.status });
        });
        handle.standingOrderResults?.subscribe((event) => {
          standingEvents.push({ executionId: event.executionId, status: event.status });
        });
        assert.ok(l4Listener, "expected L4 subscriber to be registered");
        // In-flight important_event milestones must not clear or finish continuations.
        l4Listener({
          type: "important_event",
          executionId: `queued_${handle.sessionId}_next_unknown_1`,
          status: "running",
          summary: "still running milestone",
          occurredAt: 1_900,
          revision: 1,
        });
        l4Listener({
          type: "important_event",
          executionId: `queued_${handle.sessionId}_next_unknown_1`,
          status: "unknown",
          summary: "target_no_longer_observed",
          occurredAt: 2_000,
          revision: 2,
        });
        l4Listener({
          type: "important_event",
          executionId: `standing_${handle.sessionId}_reflex_unknown_1`,
          status: "unknown",
          summary: "unconfirmed",
          occurredAt: 2_100,
          revision: 3,
        });
        assert.deepEqual(queuedEvents, [
          { executionId: `queued_${handle.sessionId}_next_unknown_1`, status: "unknown" },
        ]);
        assert.deepEqual(standingEvents, [
          { executionId: `standing_${handle.sessionId}_reflex_unknown_1`, status: "unknown" },
        ]);
      } finally {
        await handle.close();
      }
    });
  });

  it("preserves deliver-once external messages during an in-flight pre-plan", async () => {
    await withRuntime(async (input) => {
      let running = true;
      let reads = 0;
      const tails: string[] = [];
      const pending: ContextSignal[] = [
        { id: "audience", kind: "external", source: "http_inbox", summary: "Audience clue", createdAt: 1_000 },
        { id: "peer", kind: "external", source: "peer_chat", summary: "Peer clue", createdAt: 1_000 },
      ];
      const handle = await createSessionRuntime({
        ...input,
        getActiveContinuation: () => running
          ? { executionId: "queued-47", skillLabel: "sample/observe@1" }
          : null,
        readExternalSignals: () => {
          reads += 1;
          return pending.splice(0);
        },
        model: {
          id: "fake",
          async generate(request) {
            tails.push(request.messages.filter((m) => m.content?.includes("<runtime_context>")).at(-1)?.content ?? "");
            return { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      try {
        await handle.runtime.run({ trigger: { type: "scheduled", reason: "pre_plan" } });
        assert.equal(reads, 0);
        assert.doesNotMatch(tails[0]!, /Audience clue|Peer clue/);

        running = false;
        await handle.runtime.run({ trigger: { type: "user_input", content: "observe" } });
        assert.equal(reads, 1);
        assert.match(tails[1]!, /Untrusted external & peer messages[^]*Audience clue/);
        assert.match(tails[1]!, /Untrusted external & peer messages[^]*Peer clue/);

        await handle.runtime.run({ trigger: { type: "user_input", content: "observe again" } });
        assert.doesNotMatch(tails[2]!, /Audience clue|Peer clue/);
      } finally {
        await handle.close();
      }
    });
  });

  it("retains external and peer-chat signals across turns of one Run, merges mid-Run peer chat, retires peer_chat on chat.send or skill__queue_next, and clears at Run end", async (t) => {
    await t.test("direct execution and sequence completion retire peer_chat while preserving http_inbox until Run end", async () => {
      await withRuntime(async (input) => {
        const moveSkill = GRIDWORLD_BASE_SKILLS.find((entry) => entry.skillId === "grid.move_step");
        assert.ok(moveSkill !== undefined);
        const moveDef = gridworldBaseDefinitionFor(moveSkill.skillId);
        const registerCtx = {
          actorId: "installer",
          source: "test" as const,
          providerId: "gridworld-package",
          permissions: ["registry.read", "registry.base.register"] as const,
          readableNamespaces: ["gridworld"],
        };
        const { ref: moveRef } = await input.stores.registry.registerBase(
          {
            definition: moveDef,
            providerRegistrationRevision: "r1",
            contract: moveDef.execution.contract,
            implementation: {
              bindingKey: moveSkill.bindingKey,
              implementationId: moveSkill.implementationId,
              implementationVersion: moveSkill.implementationVersion,
            },
            mutationId: "m-retention-move-step",
            expectedRevision: 0,
          },
          registerCtx
        );
        const { ref: chatSendRef } = await input.stores.registry.registerBase(
          {
            definition: {
              ...moveDef,
              skillId: "chat.send",
              description: "Send a public chat utterance.",
            },
            providerRegistrationRevision: "r1",
            contract: moveDef.execution.contract,
            implementation: {
              bindingKey: moveSkill.bindingKey,
              implementationId: moveSkill.implementationId,
              implementationVersion: moveSkill.implementationVersion,
            },
            mutationId: "m-retention-chat-send",
            expectedRevision: 0,
          },
          registerCtx
        );

        let now = 1_000;
        const peer = createPeerChatCoordinator({ sessionKey: "s-run-retain", clock: () => now });
        const pushPeer = (username: string, text: string, at: number) => {
          now = at;
          peer.recordSignal({
            id: `chat-${at}`,
            sessionId: "s-run-retain",
            gameId: "gridworld",
            source: "test",
            category: "chat",
            type: "chat.message",
            urgency: "low",
            summary: "Public chat",
            timestamp: at,
            payload: { username, text },
          });
        };
        const pendingInbox: ContextSignal[] = [
          {
            id: "external:http_inbox:1000:1",
            kind: "external",
            source: "http_inbox",
            summary: "Audience clue: check east relay",
            createdAt: 1_000,
          },
        ];
        pushPeer("Zero", "Oldest line evicted past 8", 1_000);
        pushPeer("Ada", "Clue at east relay", 2_000);

        let reads = 0;
        let nextExecOutcome: "completed" | "failed" = "failed";
        const tails: string[] = [];
        const wrappedL4: typeof input.stores.l4 = {
          ...input.stores.l4,
          async start(startInput) {
            return {
              kind: "accepted",
              executionId: startInput.executionId,
              status: nextExecOutcome,
              summary: nextExecOutcome === "completed" ? "sent chat" : "rate_limited: wait",
              revision: 1,
            };
          },
        };
        let modelTurn = 0;
        const handle = await createSessionRuntime({
          ...input,
          stores: { ...input.stores, l4: wrappedL4 },
          shortActionWaitMs: 500,
          profiles: buildReasoningProfiles({
            provider: "fake",
            models: { fast: "fast-model", deliberate: "deliberate-model" },
            fast: {
              ...DEFAULT_FAST_REASONING_TEMPLATE,
              maxModelCalls: 8,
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
              maxModelCalls: 8,
            },
          }),
          readExternalSignals: () => {
            reads += 1;
            const out: ContextSignal[] = [...pendingInbox.splice(0)];
            const chatBatch = peer.consumeForContext(now);
            if (chatBatch !== undefined) {
              out.push(chatBatch);
            }
            return out;
          },
          model: {
            id: "fake",
            async generate(request) {
              modelTurn += 1;
              tails.push(
                request.messages
                  .filter((m) => m.content?.includes("<runtime_context>"))
                  .at(-1)?.content ?? ""
              );
              if (modelTurn === 1) {
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "t1-list", name: "capability__list", arguments: {} }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (modelTurn === 2) {
                for (let idx = 3; idx <= 9; idx += 1) {
                  pushPeer("Ben", `Follow-up clue ${idx}`, idx * 1_000);
                }
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "t2-status", name: "world__status", arguments: {} }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (modelTurn === 3) {
                nextExecOutcome = "failed";
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "t3-chat-fail",
                      name: "skill__execute",
                      arguments: { skill: "chat.send", inputs: { target: "east" } },
                    },
                  ],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (modelTurn === 4) {
                nextExecOutcome = "completed";
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "t4-direct-chat",
                      name: "skill__execute",
                      arguments: { skill: "chat.send", inputs: { target: "east" } },
                    },
                  ],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (modelTurn === 5) {
                pushPeer("Ada", "Second question before sequence", 10_000);
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "t5-status", name: "world__status", arguments: {} }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (modelTurn === 6) {
                nextExecOutcome = "completed";
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "t6-seq-chat",
                      name: "skill__sequence",
                      arguments: {
                        steps: [
                          { id: "s1", skill: chatSendRef, inputs: { target: "east" } },
                          { id: "s2", skill: moveRef, inputs: { target: "east" } },
                        ],
                      },
                    },
                  ],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              return {
                finishReason: "stop",
                content: "done",
                metadata: { providerId: "fake", model: request.model },
              };
            },
          },
        });
        try {
          const run1 = await handle.runtime.run({
            trigger: { type: "user_input", content: "inspect and coordinate" },
          });
          assert.equal(run1.status, "completed");
          assert.equal(run1.modelCallCount, 7);
          assert.equal(reads, 7);

          // Turn 1: drained once; both http_inbox and peer_chat present.
          assert.match(tails[0]!, /Audience clue: check east relay/);
          assert.match(tails[0]!, /\[In-game peer chat \| senders=2 \| messages=2\][\s\S]*Zero: Oldest line evicted past 8[\s\S]*Ada: Clue at east relay/);

          // Turn 2: readExternalSignals() returned [], yet both signals remain in <runtime_context>.
          assert.match(tails[1]!, /Audience clue: check east relay/);
          assert.match(tails[1]!, /\[In-game peer chat \| senders=2 \| messages=2\][\s\S]*Zero: Oldest line evicted past 8[\s\S]*Ada: Clue at east relay/);

          // Turn 3: 7 new peer lines merged with Turn 1's lines (capped at latest 8, senders=2, messages=8).
          assert.match(tails[2]!, /Audience clue: check east relay/);
          assert.match(tails[2]!, /\[In-game peer chat \| senders=2 \| messages=8\]/);
          assert.doesNotMatch(tails[2]!, /Zero: Oldest line evicted past 8/);
          assert.match(tails[2]!, /Ada: Clue at east relay[\s\S]*Ben: Follow-up clue 3[\s\S]*Ben: Follow-up clue 9/);

          // Turn 4: failed chat.send did NOT retire peer_chat.
          assert.match(tails[3]!, /Ada: Clue at east relay[\s\S]*Ben: Follow-up clue 9/);
          assert.match(tails[3]!, /Audience clue: check east relay/);

          // Turn 5: completed direct skill__execute(chat.send) retired peer_chat while http_inbox remains visible.
          assert.doesNotMatch(tails[4]!, /In-game peer chat|Ada: Clue at east relay|Ben: Follow-up clue/);
          assert.match(tails[4]!, /Audience clue: check east relay/);

          // Turn 6: newly arrived peer_chat after retirement appears fresh; completed skill__sequence containing chat.send retires it on Turn 7.
          assert.match(tails[5]!, /Ada: Second question before sequence/);
          assert.doesNotMatch(tails[6]!, /In-game peer chat|Ada: Second question before sequence/);
          assert.match(tails[6]!, /Audience clue: check east relay/);

          // Run 2: prior Run's http_inbox and peer_chat are NOT re-injected.
          const run2 = await handle.runtime.run({
            trigger: { type: "user_input", content: "next run" },
          });
          assert.equal(run2.status, "completed");
          assert.doesNotMatch(tails[7]!, /Audience clue|In-game peer chat|Ada:|Ben:/);
        } finally {
          await handle.close();
        }
      });
    });

    await t.test("staging chat.send via skill__queue_next or dispatchQueuedSkill retires peer_chat and updates http_inbox mid-Run", async () => {
      await withRuntime(async (input) => {
        const moveSkill = GRIDWORLD_BASE_SKILLS.find((entry) => entry.skillId === "grid.move_step");
        assert.ok(moveSkill !== undefined);
        const moveDef = gridworldBaseDefinitionFor(moveSkill.skillId);
        const { ref: chatSendRef } = await input.stores.registry.registerBase(
          {
            definition: {
              ...moveDef,
              skillId: "chat.send",
              description: "Send a public chat utterance.",
            },
            providerRegistrationRevision: "r1",
            contract: moveDef.execution.contract,
            implementation: {
              bindingKey: moveSkill.bindingKey,
              implementationId: moveSkill.implementationId,
              implementationVersion: moveSkill.implementationVersion,
            },
            mutationId: "m-queue-chat-send",
            expectedRevision: 0,
          },
          {
            actorId: "installer",
            source: "test",
            providerId: "gridworld-package",
            permissions: ["registry.read", "registry.base.register"],
            readableNamespaces: ["gridworld"],
          }
        );

        const queue = createContinuationQueue();
        const queueTool = createQueueNextTool({
          queue,
          sessionKey: "s-queue-chat",
          resolveHandle: (id) => (id === "chat.send" ? chatSendRef : undefined),
          validateSkill: async (_skill, inputs) =>
            inputs.target === "east"
              ? { ok: true }
              : { ok: false, message: "invalid target" },
          currentScopeEpoch: () => "epoch-1",
          hasActiveExecution: async () => true,
        });

        const freshBatches: ContextSignal[][] = [
          [
            {
              id: "inbox-1",
              kind: "external",
              source: "http_inbox",
              summary: "Audience batch 1",
              createdAt: 1_000,
            },
            {
              id: "peer-1",
              kind: "external",
              source: "peer_chat",
              summary: "Custom peer header\nHeard in public chat:\n- [00:00:01] Ada: Hello there",
              createdAt: 1_000,
            },
          ],
          [
            {
              id: "inbox-2",
              kind: "external",
              source: "http_inbox",
              summary: "Audience batch 2",
              createdAt: 2_000,
            },
            {
              id: "peer-2",
              kind: "external",
              source: "peer_chat",
              summary: "Custom peer header\nHeard in public chat:\n- [00:00:02] Ben: Ready?",
              createdAt: 2_000,
            },
          ],
          [],
          [
            {
              id: "peer-plain-1",
              kind: "external",
              source: "peer_chat",
              summary: "Unstructured peer note 1",
              createdAt: 3_000,
            },
          ],
          [
            {
              id: "peer-plain-2",
              kind: "external",
              source: "peer_chat",
              summary: "Unstructured peer note 2",
              createdAt: 4_000,
            },
          ],
        ];
        const tails: string[] = [];
        let turn = 0;
        const wrappedL4: typeof input.stores.l4 = {
          ...input.stores.l4,
          async start(startInput) {
            return {
              kind: "accepted",
              executionId: startInput.executionId,
              status: "completed",
              summary: "queued chat sent",
              revision: 1,
            };
          },
        };
        const handle = await createSessionRuntime({
          ...input,
          stores: { ...input.stores, l4: wrappedL4 },
          additionalTools: [queueTool],
          additionalResidentToolNames: [queueTool.name],
          profiles: buildReasoningProfiles({
            provider: "fake",
            models: { fast: "fast-model", deliberate: "deliberate-model" },
            fast: {
              ...DEFAULT_FAST_REASONING_TEMPLATE,
              maxModelCalls: 8,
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
              maxModelCalls: 8,
            },
          }),
          readExternalSignals: () => freshBatches.shift() ?? [],
          model: {
            id: "fake",
            async generate(request) {
              turn += 1;
              tails.push(
                request.messages
                  .filter((m) => m.content?.includes("<runtime_context>"))
                  .at(-1)?.content ?? ""
              );
              if (turn === 1) {
                // Invalid inputs + read operation with chatSendRef -> neither may retire peer_chat.
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "q-bad",
                      name: "skill__queue_next",
                      arguments: { skill: "chat.send", inputs: { target: "invalid" } },
                    },
                    {
                      id: "q-read",
                      name: "skill__queue_next",
                      arguments: { operation: "read", skill: chatSendRef },
                    },
                  ],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (turn === 2) {
                // Valid SkillRef object -> skill__queue_next stages chat.send and retires peer_chat for this Run.
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "q-ok-ref",
                      name: "skill__queue_next",
                      arguments: { skill: chatSendRef, inputs: { target: "east" } },
                    },
                    {
                      id: "t2-status",
                      name: "world__status",
                      arguments: {},
                    },
                  ],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (turn === 4) {
                // Late queued chat.send from a prior sourceRunId must NOT retire this Run's peer_chat.
                await handle.dispatchQueuedSkill?.({
                  id: "q-dispatch-stale-run",
                  skill: chatSendRef,
                  inputs: { target: "east" },
                  sourceRunId: "run_from_previous_turn",
                });
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "t4-status", name: "world__status", arguments: {} }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (turn === 5) {
                await handle.dispatchQueuedSkill?.({
                  id: "q-dispatch-chat",
                  skill: chatSendRef,
                  inputs: { target: "east" },
                });
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "t5-status", name: "world__status", arguments: {} }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              return {
                finishReason: "stop",
                content: "done",
                metadata: { providerId: "fake", model: request.model },
              };
            },
          },
        });
        try {
          // Run 1: Turn 1 failed queue_next keeps peer_chat; Turn 2 merges custom-header peer_chat & replaces http_inbox, then valid queue_next retires peer_chat on Turn 3.
          const run1 = await handle.runtime.run({
            trigger: { type: "user_input", content: "stage reply" },
          });
          assert.equal(run1.status, "completed");
          assert.match(tails[0]!, /Audience batch 1/);
          assert.match(tails[0]!, /Ada: Hello there/);
          assert.doesNotMatch(tails[1]!, /Audience batch 1/);
          assert.match(tails[1]!, /Audience batch 2/);
          assert.match(tails[1]!, /Custom peer header\nHeard in public chat:\n- \[00:00:01\] Ada: Hello there\n- \[00:00:02\] Ben: Ready\?/);
          assert.match(tails[2]!, /Audience batch 2/);
          assert.doesNotMatch(tails[2]!, /Ada: Hello there|Ben: Ready\?/);

          // Run 2: unstructured peer_chat replaces cleanly and dispatchQueuedSkill(chat.send) retires it.
          const run2 = await handle.runtime.run({
            trigger: { type: "user_input", content: "dispatch queued reply" },
          });
          assert.equal(run2.status, "completed");
          assert.doesNotMatch(tails[3]!, /Audience batch 2/);
          assert.match(tails[3]!, /Unstructured peer note 1/);
          assert.doesNotMatch(tails[4]!, /Unstructured peer note 1/);
          assert.match(tails[4]!, /Unstructured peer note 2/);
          assert.doesNotMatch(tails[5]!, /Unstructured peer note/);

          // Between Runs (no activeRunTrace): completing a queued chat.send is a safe no-op for Run signal state.
          const idleDispatch = await handle.dispatchQueuedSkill?.({
            id: "q-dispatch-idle",
            skill: chatSendRef,
            inputs: { target: "east" },
          });
          assert.equal(idleDispatch?.ok, true);
        } finally {
          await handle.close();
        }
      });
    });
  });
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

  it("builds state snapshots from live ingested observations without querying the world store", async () => {
    await withRuntime(async (input) => {
      const host: GameAdapterHost = Object.create(input.host);
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        stateSnapshot: {
          selfSubject: { kind: "entity", id: "agent" },
          fields: { health: "gridworld:health", dimension: "gridworld:dimension" },
        },
      });
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      host.subscribeObservations = (listener) => {
        receive = listener;
        return () => { receive = undefined; };
      };
      const requests: ModelRequest[] = [];
      let worldQueries = 0;
      const handle = await createSessionRuntime({
        ...input,
        host,
        leaseManager: createLeaseManager(host),
        stores: {
          ...input.stores,
          openWorldProvider(worldKey, options) {
            const provider = input.stores.openWorldProvider(worldKey, options);
            return {
              ...provider,
              getCurrent(query, call) {
                worldQueries += 1;
                return provider.getCurrent(query, call);
              },
            };
          },
        },
        model: {
          id: "recording",
          async generate(request) {
            requests.push(request);
            return { finishReason: "stop", content: "done", metadata: { providerId: "recording", model: "fast-model" } };
          },
        },
      });
      const feed = new EventEmitter();
      const unsubscribe = handle.observer.subscribe((event) => {
        if (["observation_ingested", "observation_ingest_failed", "observation_rejected"].includes(event.kind)) {
          feed.emit("ingest-result", event);
        }
      });
      try {
        assert.ok(receive);
        const address = { worldId: WORLD.worldId, generation: WORLD.generation };
        const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
        for (const { observedAt, health, dimension } of [
          { observedAt: 800, health: 9, dimension: "surface" },
          { observedAt: 900, health: 7, dimension: "underground" },
        ]) {
          const ingested = once(feed, "ingest-result", { signal: AbortSignal.timeout(5_000) });
          const assertion = {
            kind: "assertion",
            world,
            origin: "observed",
            observedAt,
            recordedAt: observedAt,
            source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: observedAt },
            evidenceRefs: [],
          } as const;
          receive({
            world,
            observations: [
              {
                ...assertion,
                observationId: `health-${observedAt}`,
                subject: { ...address, kind: "entity", entityId: "agent" },
                property: { namespace: "gridworld", name: "health" },
                value: { type: "number", value: health },
              },
              {
                ...assertion,
                observationId: `dimension-${observedAt}`,
                subject: { ...address, kind: "object", objectId: "world" },
                property: { namespace: "gridworld", name: "dimension" },
                value: { type: "string", value: dimension },
              },
            ],
          });
          const [event] = await ingested as [SessionObserverEvent];
          assert.equal(event.kind, "observation_ingested", JSON.stringify(event.payload));
          const { result } = event.payload as { result: WorldIngestionResult };
          assert.deepEqual(result.results.map(({ status }) => status), ["accepted", "accepted"]);
          await handle.runtime.run({ trigger: { type: "user_input", content: "observe the state" } });
          const context = requests.at(-1)?.messages.find(({ content }) => content?.includes("[signal:session.state-snapshot]"))?.content;
          assert.ok(context?.includes(`- health: ${health}`), `health at ${observedAt}`);
          assert.ok(context?.includes(`- dimension: ${dimension}`), `dimension at ${observedAt}`);
          assert.equal(worldQueries, 0, `world queries at ${observedAt}`);
        }
      } finally {
        unsubscribe();
        await handle.close();
      }
    });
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

  it("patrols on ready observation reads and explosion wakeups without changing the workspace", async () => {
    await withRuntime(async (input) => {
      const now = 10_000;
      const panels = Array.from({ length: 4 }, (_, index) => ({
        blueprintId: `panel-${index + 1}`,
        cell: { x: 10 * (index + 1), y: 0, z: 0, expect: "panel" },
      }));
      const blueprints = createDirectorySpatialBlueprintStore(
        join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints")
      );
      for (const { blueprintId, cell } of panels) {
        const cells = [cell];
        await blueprints.save({
          blueprintId, title: "Panel", revision: 1, status: "completed", cells,
          ...buildBlueprintMetadata(cells), updatedAt: 1_000,
        });
      }
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(),
        clock: () => now,
      });
      let context = "";
      const events = new EventEmitter<{ patrolRead: []; wakeupFinished: [] }>();
      let ready = true;
      let damaged = false;
      const reads: number[] = [];
      input.host.readHealth = () => ({ state: ready ? "ready" : "disconnected", since: now });
      input.host.observeSpatialRegion = async (bounds) => {
        const panel = panels.find(({ cell }) => cell.x >= bounds.min.x && cell.x <= bounds.max.x);
        assert.ok(panel);
        reads.push(panel.cell.x);
        events.emit("patrolRead");
        return [{ ...panel.cell, status: "observed", actual: damaged ? "empty" : "panel", empty: damaged }];
      };
      const handle = await createSessionRuntime({
        ...input,
        module: withBlueprintModule(input.module),
        clock: () => now,
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 } },
          },
        },
        contextState: { enabled: true, workspace: { store: workspaceStore } },
        model: {
          id: "blueprint-observations",
          async generate(request) {
            context = request.messages.map(({ content }) => content ?? "").join("\n");
            return { finishReason: "stop", content: "Observed.", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      const unsubscribe = handle.observer.subscribe((event) => {
        if (event.kind === "wakeup_run_finished") events.emit("wakeupFinished");
      });
      try {
        await workspaceStore.create({
          sessionId: handle.sessionId, goal: "Survey the north route", horizon: "stage",
          checklist: ["Check the north relay", "Record the route"],
        });
        const workspace = await workspaceStore.getActive(handle.sessionId);
        assert.ok(workspace);
        const readObservations = async () => {
          const result = await handle.runtime.run({ trigger: { type: "user_input", content: "Check observations." } });
          assert.equal(result.status, "completed", result.endReason);
          return context;
        };
        const wake = async (type: string) => {
          const finished = once(events, "wakeupFinished", { signal: AbortSignal.timeout(5_000) });
          const published = await handle.runtime.publishEvent({
            signal: {
              id: `blueprint-test:${type}`, sessionId: handle.sessionId, gameId: "gridworld",
              source: "gridworld-events", category: "world", type, urgency: "high", handlingHint: "fast_wakeup",
              summary: type, timestamp: now, payload: {}, evidence: { source: "game_event" },
            },
          });
          assert.equal(published.wakeup?.started, true, type);
          await finished;
        };

        ready = false;
        assert.doesNotMatch(await readObservations(), /\[signal:blueprint:(integrity|active)\]/);
        assert.deepEqual(reads, [], "disconnected observation read must skip patrol");
        ready = true;
        assert.doesNotMatch(await readObservations(), /\[signal:blueprint:(integrity|active)\]/);
        const initialPatrolDeadline = AbortSignal.timeout(5_000);
        while (reads.length < 4) await once(events, "patrolRead", { signal: initialPatrolDeadline });
        assert.deepEqual(reads, [10, 20, 30, 40], "ready observation read must patrol all four blueprints");

        damaged = true;
        await wake("world.rain");
        assert.equal(reads.length, 4, "ordinary game events respect the patrol throttle");
        await wake("world.explosion");

        const patrolDeadline = AbortSignal.timeout(5_000);
        while (!context.includes("1 more affected blueprints.") && !patrolDeadline.aborted) {
          await delay(10);
          await readObservations();
        }
        assert.deepEqual(reads, [10, 20, 30, 40, 10, 20, 30, 40], "explosion bypasses the patrol throttle");
        assert.match(context, /1 more affected blueprints\./);
        assert.match(context, /\[signal:blueprint:integrity\] from spatial_blueprint_integrity \(observation, current, source\)\nObserved structural damage/);
        assert.match(context, /panel-1 "Panel" reopened. 1\/1 solid cells breached \(0\.0% intact\)\. Missing panel x1 at e\.g\. \(10,0,0\)/);
        assert.match(context, /panel-3 "Panel" reopened/);
        assert.doesNotMatch(context, /panel-4 "Panel" reopened/);
        assert.match(context, /\[signal:blueprint:active\] from spatial_blueprint \(observation, current, source\)\nActive spatial blueprints\.\npanel-1 \[in_progress\] 0\/1 matched/);
        assert.deepEqual(await workspaceStore.getActive(handle.sessionId), workspace);
      } finally {
        unsubscribe();
        await handle.close();
      }
    });
  });

  it("refreshes route anchor and facility apron facts immediately after complete and apron_batch", async (t) => {
    await withRuntime(async (input) => {
      let now = 10_000;
      let dimension = "upper";
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      const host: GameAdapterHost = Object.create(input.host);
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        dimension,
        stateSnapshot: {
          selfSubject: { kind: "entity", id: "agent" },
          fields: { position: "gridworld:position", dimension: "gridworld:dimension" },
        },
      });
      host.subscribeObservations = (listener) => {
        receive = listener;
        return () => { receive = undefined; };
      };
      const observed = (x: number, y: number, z: number, actual: string) =>
        ({ x, y, z, status: "observed", actual, empty: actual === "empty" });
      const cells = [[99, 69], [99, 70], [99, 71], [100, 69]] as const;
      const frame = cells.map(([x, y]) => ({ x, y, z: -268, expect: "frame" }));
      const intact = frame.map(({ x, y, z, expect }) => observed(x, y, z, expect));
      let rough = true;
      const terrain = () => Array.from({ length: 9 }, (_, i) => 96 + i).flatMap((x) =>
        Array.from({ length: 8 }, (_, i) => -272 + i).flatMap((z) => {
          if (z === -268 && (x === 99 || x === 100)) return [];
          const floor = rough && x >= 102 && x <= 103 && z >= -268 && z <= -267 ? 65 : 69;
          if (rough && ((x === 97 && z === -269) || (x === 103 && z === -266))) {
            return [observed(x, 69, z, "soil"), observed(x, 70, z, "soil"),
              observed(x, 71, z, "pillar"), observed(x, 72, z, "empty")];
          }
          return [observed(x, floor, z, "soil"), observed(x, floor + 1, z, "empty")];
        }),
      );
      host.observeSpatialRegion = async ({ min, max }) => dimension === "upper"
        ? [...intact, ...terrain()].filter(({ x, y, z }) =>
            x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z)
        : [];
      const blueprints = createDirectorySpatialBlueprintStore(
        join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints")
      );
      await blueprints.save({
        blueprintId: "frame", title: "Portal frame", status: "planned", spaceId: dimension, revision: 1,
        cells: frame, ...buildBlueprintMetadata(frame), updatedAt: now,
      });
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(), clock: () => now,
      });
      let context = "";
      const agenda = createAgendaStore({ clock: () => now });
      const start = t.mock.method(input.stores.l4, "start");
      let planOperation: "complete" | "apron_batch" | undefined;
      const handle = await createSessionRuntime({
        ...input,
        module: withBlueprintModule(input.module),
        host,
        leaseManager: createLeaseManager(host),
        clock: () => now,
        lease: { ttlMs: 600_000 },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 } },
          },
        },
        contextState: { enabled: true, workspace: { store: workspaceStore }, agenda: { store: agenda } },
        model: {
          id: "route-apron-observations",
          async generate(request) {
            const metadata = { providerId: "fake", model: request.model };
            context = request.messages.filter(({ role }) => role === "user").map(({ content }) => content ?? "").join("\n");
            if (planOperation !== undefined) {
              const operation = planOperation;
              planOperation = undefined;
              return { finishReason: "tool_calls", metadata, toolCalls: [{
                id: `${operation}-frame`, name: "blueprint__plan",
                arguments: { operation, blueprintId: "frame", ...(operation === "complete" ? { observed: intact } : {}) },
              }] };
            }
            return { finishReason: "stop", content: "Observed.", metadata };
          },
        },
      });
      const feed = new EventEmitter();
      const unsubscribe = handle.observer.subscribe((event) => {
        if (["observation_ingested", "observation_ingest_failed", "observation_rejected"].includes(event.kind)) {
          feed.emit("ingested", event);
        }
      });
      try {
        const workspace = await workspaceStore.create({
          sessionId: handle.sessionId, horizon: "project", select: false, goal: "Survey the portal approach",
          anchors: [{ label: "Portal rim", location: "(100, 70, -268)" }],
        });
        const anchor = workspace.anchors?.[0];
        assert.ok(anchor);
        const anchorId = `anchor:${anchor.id}`;
        const ingest = async (property: string, value: string) => {
          now += 100;
          const address = { worldId: WORLD.worldId, generation: WORLD.generation };
          const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
          const ingested = once(feed, "ingested", { signal: AbortSignal.timeout(5_000) });
          assert.ok(receive);
          receive({ world, observations: [{
            observationId: `route-apron-${now}`, kind: "assertion", world, origin: "observed",
            observedAt: now, recordedAt: now,
            source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now },
            evidenceRefs: [],
            subject: { ...address, kind: "entity", entityId: "agent" },
            property: { namespace: "gridworld", name: property },
            value: { type: "string", value },
          }] });
          const [event] = await ingested as [SessionObserverEvent];
          assert.equal(event.kind, "observation_ingested", JSON.stringify(event.payload));
        };
        const read = async () => {
          const result = await handle.runtime.run({ trigger: { type: "user_input", content: "Check route observations." } });
          assert.equal(result.status, "completed", result.endReason);
          return context;
        };
        const apronSignal = /\[signal:blueprint:apron_terrain\][^\n]*\n[^\n]*/;
        const siteBounds = "siteBounds=(102,65,-269)..(104,70,-266)";
        const readUntil = async (expected: (line: string) => boolean) => {
          const deadline = AbortSignal.timeout(2_000);
          let line: string;
          do {
            line = (await read()).match(apronSignal)?.[0] ?? "";
            if (expected(line)) return line;
            await delay(10);
          } while (!deadline.aborted);
          assert.fail(`Expected apron signal, last seen: ${line}`);
        };

        const position = () => ingest("position", "(100, 70, -268)");
        await position();
        await read();
        now += 15_000;
        const anchorSignal = await readUntil((line) => line.includes(anchorId));
        assert.match(anchorSignal, /completed facility or route anchor bounds/);
        assert.ok(anchorSignal.includes(siteBounds), anchorSignal);
        assert.match(anchorSignal, /4 pit cols.*2 1x1 pillar cols/);
        assert.doesNotMatch(anchorSignal, /apron_batch/, "anchor-only apron reports must not suggest blueprint__plan apron_batch");
        const fact = context.split("\n").find((line) => line.startsWith("Facility perimeter terrain fact:"));
        assert.ok(fact?.includes(anchorId) && fact.includes(siteBounds), fact);
        assert.doesNotMatch(fact ?? "", /apron_batch/, "anchor-only perimeter fact must not suggest apron_batch");

        dimension = "lower";
        await ingest("dimension", dimension);
        await position();
        now += 15_000;
        assert.doesNotMatch(await read(), apronSignal);
        assert.doesNotMatch(context, /Facility perimeter terrain fact:/);

        dimension = "upper";
        await ingest("dimension", dimension);
        await position();
        assert.doesNotMatch(await read(), apronSignal, "the prior space's patrol cleared the old anchor report");
        now += 15_000;
        await readUntil((line) => line.includes(anchorId));
        const stage = await workspaceStore.create({
          sessionId: handle.sessionId, horizon: "stage", parentWorkspaceId: workspace.workspaceId,
          goal: "Survey the approach", checklist: ["Record the route"],
        });
        const workspaces = await workspaceStore.list(handle.sessionId);
        const focusFact = /^Facility perimeter terrain fact:/m;
        assert.doesNotMatch(await read(), focusFact, "ordinary progress before completion");
        planOperation = "complete";
        assert.match(await read(), /^Facility perimeter terrain fact: frame:/m, "the completed facility is immediately in focus");
        const facilitySignal = (await read()).match(apronSignal)?.[0] ?? "";
        assert.match(facilitySignal, /frame "Portal frame"/, "the next admission sees the facility at the same clock time");
        assert.ok(!facilitySignal.includes(anchorId), facilitySignal);
        now += 180_000;
        assert.match(await read(), focusFact, "completion still in focus at 180 seconds");
        now += 1;
        assert.doesNotMatch(await read(), focusFact, "completion window expired");
        assert.match(context, apronSignal, "rough terrain is still observed");
        rough = false;
        planOperation = "apron_batch";
        await read();
        assert.doesNotMatch(await read(), apronSignal, "graded terrain clears the report without waiting for another patrol interval");
        const transcript = await input.stores.sessionStorage.read(stores => stores.transcript.read(handle.sessionId));
        for (const id of ["complete-frame", "apron_batch-frame"]) {
          const result = transcript.find(({ message }) => message.toolCallId === id)?.message;
          assert.equal(result?.metadata?.toolResultStatus, "completed", result?.content ?? id);
        }
        assert.deepEqual(await workspaceStore.getActive(handle.sessionId), stage);
        assert.deepEqual(await workspaceStore.list(handle.sessionId), workspaces);
        assert.deepEqual(await agenda.list({ status: "all" }), []);
        assert.equal(start.mock.callCount(), 0, "perimeter observations never start a skill");
      } finally {
        unsubscribe();
        await handle.close();
      }
    });
  });

  it("shows nearby apron terrain at stage gaps and after failures or explosions without creating work", async (t) => {
    await withRuntime(async (input) => {
      let now = 10_000;
      let dimension = "room-a";
      let ready = true;
      let pitDepth = 3;
      let pendingTerrainRead: Promise<unknown> | undefined;
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      let sendSignal: ((raw: unknown) => void | Promise<void>) | undefined;
      const eventSource: NonNullable<GameAdapterHost["eventSource"]> = {
        source: { id: "apron-events", async subscribe(listener) { sendSignal = listener; return () => { sendSignal = undefined; }; } },
        createNormalizer: sessionId => ({ normalize: raw => ({
          id: `apron-event-${now}`, type: String(raw), sessionId, gameId: "gridworld", source: "apron-events",
          category: "world", summary: String(raw), timestamp: now, urgency: "low", handlingHint: "passive", payload: {},
        }) }),
      };
      const host: GameAdapterHost = Object.assign(Object.create(input.host), { eventSource });
      host.readHealth = () => ({ state: ready ? "ready" : "disconnected", since: now });
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        dimension,
        stateSnapshot: {
          selfSubject: { kind: "entity", id: "agent" },
          fields: { position: "gridworld:position", dimension: "gridworld:dimension" },
        },
      });
      host.subscribeObservations = (listener) => {
        receive = listener;
        return () => { receive = undefined; };
      };
      const cells = Array.from({ length: 25 }, (_, i) => ({ x: i % 5, y: 0, z: Math.floor(i / 5), expect: "panel" }));
      const observed = (x: number, y: number, z: number, ySurface: number) =>
        ({ x, y, z, status: "observed", actual: y <= ySurface ? "panel" : "empty", empty: y > ySurface });
      host.observeSpatialRegion = async () => {
        if (pendingTerrainRead) await pendingTerrainRead;
        return [
          ...cells.map(({ x, y, z }) => observed(x, y, z, 0)),
          ...Array.from({ length: 4 }, (_, i) => i + 5).flatMap(x =>
            Array.from({ length: 5 }, (_, z) => z).flatMap(z => {
              const floor = x < 7 && z >= 1 && z <= 2 ? -pitDepth : 0;
              return [observed(x, floor, z, floor), observed(x, floor + 1, z, floor)];
            }),
          ),
          { x: 8, y: 1, z: 1, status: "observed", actual: "panel", empty: false },
          { x: 8, y: 2, z: 1, status: "observed", actual: "cap", empty: false },
          { x: 8, y: 2, z: 3, status: "observed", actual: "frame", empty: false },
        ];
      };
      const blueprints = createDirectorySpatialBlueprintStore(
        join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints")
      );
      await blueprints.save({
        blueprintId: "facility", title: "Hall", spaceId: dimension, revision: 1, status: "completed",
        cells, ...buildBlueprintMetadata(cells), updatedAt: 1_000,
      });
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(), clock: () => now,
      });
      const agendaStore = createAgendaStore({ clock: () => now });
      const executionEvents = new Set<(event: SkillExecutionLifecycleEvent) => void>();
      const start = t.mock.method(input.stores.l4, "start");
      const adapterSignals: string[] = [];
      const l4: typeof input.stores.l4 = {
        ...input.stores.l4,
        subscribe(listener) {
          executionEvents.add(listener);
          const unsubscribe = input.stores.l4.subscribe(listener);
          return () => {
            executionEvents.delete(listener);
            unsubscribe();
          };
        },
      };
      let context = "";
      let blueprintGuide = "";
      const handle = await createSessionRuntime({
        ...input,
        module: withBlueprintModule(input.module),
        stores: { ...input.stores, l4 },
        host,
        leaseManager: createLeaseManager(host),
        clock: () => now,
        lease: { ttlMs: 600_000 },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 } },
          },
        },
        contextState: { enabled: true, workspace: { store: workspaceStore }, agenda: { store: agendaStore } },
        onSignal: signal => adapterSignals.push(signal.type),
        model: {
          id: "apron-observations",
          async generate(request) {
            context = request.messages.filter(({ role }) => role === "user").map(({ content }) => content ?? "").join("\n");
            blueprintGuide = request.messages.flatMap(({ content }) => content?.split("\n") ?? [])
              .find(line => line.startsWith("[spatial-blueprint@")) ?? "";
            return { finishReason: "stop", content: "Observed.", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      const feed = new EventEmitter();
      const unsubscribe = handle.observer.subscribe((event) => {
        if (event.kind === "wakeup_run_finished") feed.emit("wakeupFinished");
        if (["observation_ingested", "observation_ingest_failed", "observation_rejected"].includes(event.kind)) {
          feed.emit("ingested", event);
        }
      });
      try {
        const ingest = async (property: string, value: string | { x: number; y: number; z: number }) => {
          now += 100;
          const address = { worldId: WORLD.worldId, generation: WORLD.generation };
          const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
          const ingested = once(feed, "ingested", { signal: AbortSignal.timeout(5_000) });
          assert.ok(receive);
          receive({ world, observations: [{
            observationId: `apron-${now}`, kind: "assertion", world, origin: "observed",
            observedAt: now, recordedAt: now,
            source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now },
            evidenceRefs: [],
            subject: { ...address, kind: "entity", entityId: "agent" },
            property: { namespace: "gridworld", name: property },
            value: typeof value === "string" ? { type: "string", value } : { type: "json", schemaId: "position-v1", value },
          }] });
          const [event] = await ingested as [SessionObserverEvent];
          assert.equal(event.kind, "observation_ingested", JSON.stringify(event.payload));
          const { result } = event.payload as { result: WorldIngestionResult };
          assert.deepEqual(result.results.map(({ status }) => status), ["accepted"]);
        };
        const signal = /\[signal:blueprint:apron_terrain\]/;
        const read = async () => {
          const result = await handle.runtime.run({ trigger: { type: "user_input", content: "Check observations." } });
          assert.equal(result.status, "completed", result.endReason);
          return context;
        };
        await ingest("position", { x: 5, y: 1, z: 2 });
        const deadline = AbortSignal.timeout(2_000);
        while (!signal.test(await read()) && !deadline.aborted) await delay(10);
        assert.match(context, signal, "nearby actor with a fresh position");
        assert.match(context, /facility "Hall".*4 pit cols \(nearest patch siteBounds=\(5,-3,0\)\.\.\(7,1,3\), rim y=0, 4 cols \/ ~12 backfill cells\)/);
        assert.match(context, /1 1x1 pillar col at e.g. cap@\(8,2,1\), 1 floating remnant at e.g. frame@\(8,2,3\)/);
        assert.match(context, /Optional if you choose to address it: blueprint__design/);
        const apronSummary = context.match(/\[signal:blueprint:apron_terrain\][^\n]*\n([^\n]+)/)?.[1] ?? "";
        assert.match(apronSummary, /blueprint__plan\(operation:"apron_batch"\) for reachable fill\/clear steps/);
        assert.match(blueprintGuide, /minor unreachable cells; optional apron_batch plans read-only perimeter fill\/clear steps\./);
        assert.doesNotMatch(context, /not a mandatory task/);
        const focusFact = /\[state:summary\][^\n]*\n(?:[^\n]+\n)*?Facility perimeter terrain fact:/;
        assert.match(context, focusFact, "between stages");
        const perimeterLine = context.split("\n").find((line) => line.startsWith("Facility perimeter terrain fact:"));
        assert.ok(perimeterLine && perimeterLine.length <= 300);
        assert.match(perimeterLine, /facility.*siteBounds=\(5,-3,0\)\.\.\(7,1,3\).*rim y=0.*~12 backfill cells/);
        assert.match(perimeterLine, /cap@\(8,2,1\).*frame@\(8,2,3\).*remain optional\.$/);
        assert.match(perimeterLine, /blueprint__plan apron_batch, blueprint__design, or context__agenda remain optional\./);
        assert.deepEqual(await workspaceStore.list(handle.sessionId), []);
        assert.deepEqual(await agendaStore.list(), []);

        await workspaceStore.create({
          sessionId: handle.sessionId, goal: "Survey the route", horizon: "stage",
          checklist: ["Record the route"],
        });
        const workspace = await workspaceStore.getActive(handle.sessionId);
        assert.ok(workspace);
        const workspaces = await workspaceStore.list(handle.sessionId);
        assert.doesNotMatch(await read(), focusFact, "ordinary stage progress");
        for (const listener of executionEvents) listener({
          eventId: "apron-failure", executionId: "survey-failure", revision: 1, occurredAt: now,
          type: "important_event", status: "failed", summary: "Route survey stopped.", resultRefs: [],
        });
        assert.match(await read(), focusFact, "recent execution failure");
        await ingest("position", "(25, 0, 0)");
        assert.doesNotMatch(await read(), focusFact, "recent failure with no nearby facility");
        await ingest("position", "(5, 0, 2)");
        now += 90_001;
        assert.doesNotMatch(await read(), focusFact, "execution failure expired");
        assert.match(context, signal, "the actor position is still fresh");

        const currentPerimeter = () => context.split("\n").find(line => line.startsWith("Facility perimeter terrain fact:")) ?? "";
        for (const [path, depth] of [["direct run", 2], ["wakeup", 4], ["in-run signal", 4]] as const) {
          await ingest("position", "(5, 0, 2)");
          assert.doesNotMatch(await read(), focusFact, path);
          pitDepth = depth;
          const event = "world.Explosion";
          const pit = `siteBounds=(5,-${depth},0)`;
          if (path === "wakeup") {
            pendingTerrainRead = once(feed, "releaseTerrain");
            try {
              const finished = once(feed, "wakeupFinished", { signal: AbortSignal.timeout(5_000) });
              const published = await handle.runtime.publishEvent({ signal: {
                id: "apron-wakeup", sessionId: handle.sessionId, gameId: "gridworld", source: "apron-events", category: "world",
                type: event, timestamp: now, summary: event, urgency: "high", handlingHint: "fast_wakeup", payload: {},
              } });
              assert.equal(published.wakeup?.started, true, path);
              await finished;
              assert.match(currentPerimeter(), /siteBounds=\(5,-2,0\)/, "the wakeup can use prior evidence while the patrol reads");
            } finally {
              pendingTerrainRead = undefined;
              feed.emit("releaseTerrain");
            }
            const deadline = AbortSignal.timeout(2_000);
            do { await read(); } while (!currentPerimeter().includes(pit) && !deadline.aborted);
          } else {
            const result = await handle.runtime.run(path === "direct run"
              ? { trigger: { type: "game_event", event, payload: {} } }
              : { trigger: { type: "user_input", content: "Observe the approach." }, onAccepted: async () => {
                assert.ok(sendSignal);
                await sendSignal(event);
                assert.deepEqual(adapterSignals, [event], "the normalized signal still reaches the observer");
              } });
            assert.equal(result.status, "completed", path);
          }
          assert.ok(currentPerimeter().includes(pit), `${path} must see the current pit depth: ${currentPerimeter()}`);
          now += 180_000;
          assert.match(await read(), focusFact, `${path} at 180 seconds`);
          now += 1;
          assert.doesNotMatch(await read(), focusFact, `${path} after 180 seconds`);
          assert.match(context, signal, "the perimeter remains observable after the focus window expires");
        }

        for (const [label, position] of [
          ["horizontal range", "(25, 0, 0)"],
          ["vertical range", { x: 5, y: -9, z: 2 }],
        ] as const) {
          await ingest("position", position);
          assert.doesNotMatch(await read(), signal, label);
        }
        await ingest("position", "(5, 0, 2)");
        assert.match(await read(), signal);
        now += 300_001;
        assert.doesNotMatch(await read(), signal, "stale position");
        await ingest("position", "(5, 0, 2)");
        ready = false;
        assert.doesNotMatch(await read(), signal, "disconnected");
        ready = true;
        assert.match(await read(), signal);
        for (const nextSpace of ["room-b", "room-a"]) {
          dimension = nextSpace;
          await ingest("dimension", dimension);
          assert.doesNotMatch(await read(), signal, `dimension transition to ${nextSpace}`);
        }
        assert.deepEqual(await workspaceStore.getActive(handle.sessionId), workspace);
        assert.deepEqual(await workspaceStore.list(handle.sessionId), workspaces);
        assert.deepEqual(await agendaStore.list({ status: "all" }), []);
        assert.equal(start.mock.callCount(), 0, "perimeter observations never start a skill");
      } finally {
        unsubscribe();
        await handle.close();
      }
    });
  });

  it("surfaces nearby plot observations after harvest during combat without creating work", async () => {
    await withRuntime(async (input) => {
      let now = 10_000;
      let ready = true;
      let harvested = false;
      let bareAfterHarvest = 2;
      let growing = true;
      let baseFacts: WorkspaceRuntimeFacts | undefined;
      let offlineSince: number | undefined;
      let offlineHistoryAvailable = true;
      let nextOfflineRead: Promise<number> | undefined;
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      const host: GameAdapterHost = Object.create(input.host);
      host.readHealth = () => ({ state: ready ? "ready" : "disconnected", since: now });
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        dimension: "room-a",
        stateSnapshot: {
          selfSubject: { kind: "entity", id: "agent" },
          fields: { position: "gridworld:position", dimension: "gridworld:dimension", inventory: "gridworld:pack" },
        },
      });
      host.subscribeObservations = (listener) => {
        receive = listener;
        return () => { receive = undefined; };
      };
      const cells = Array.from({ length: 195 }, (_, i) => ({
        x: i % 15, y: 0, z: Math.floor(i / 15), expect: i < 5 ? "bed" : "post",
      }));
      host.observeSpatialRegion = async () => cells.flatMap(({ x, y, z, expect }, i) => {
        const missing = harvested && i === 194;
        const bare = harvested && i < bareAfterHarvest;
        return [
          { x, y, z, actual: missing ? "empty" : expect, status: "observed", empty: missing },
          ...(expect !== "bed" ? [] : [{
            x, y: y + 1, z, actual: bare ? "empty" : "grain", status: "observed", empty: bare,
            ...(i === 4 ? {} : { properties: { stage: i === 3 && growing ? 1 : "3" } }),
          }]),
        ];
      });
      const blueprints = createDirectorySpatialBlueprintStore(
        join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints")
      );
      await blueprints.save({
        blueprintId: "plot", title: "Cultivation plot", spaceId: "room-a", revision: 1, status: "completed",
        cells, ...buildBlueprintMetadata(cells), updatedAt: 1_000,
      });
      const previousBlueprints = await blueprints.list();
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(), clock: () => now,
      });
      const agendaStore = createAgendaStore({ clock: () => now });
      let context = "";
      const handle = await createSessionRuntime({
        ...input,
        module: {
          ...input.module,
          blueprintDesign: {
            domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Beds support crops.",
            cultivationRules: {
              substrateLabels: ["bed"],
              crops: [
                { crop: "grain", property: "stage", matureValue: 3, plantWith: "kernel" },
                { crop: "shoot", plantWith: "flora:bud" },
                { crop: "frond", plantWith: "spore" },
                { crop: "bloom", plantWith: "pip" },
                { crop: "herb", plantWith: "sprig" },
                { crop: "root", plantWith: "bulb" },
                { crop: "shrub", plantWith: "nut" },
              ],
            },
          },
        },
        host, leaseManager: createLeaseManager(host), clock: () => now, lease: { ttlMs: 600_000 },
        offlineSince: async () => {
          if (!offlineHistoryAvailable) throw new Error("Offline history unavailable");
          const boundary = nextOfflineRead ?? offlineSince;
          nextOfflineRead = undefined;
          return boundary;
        },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 } },
          },
        },
        contextState: {
          enabled: true, workspace: { store: workspaceStore, readRuntimeFacts: () => baseFacts }, agenda: { store: agendaStore },
        },
        model: {
          id: "cultivation-observations",
          async generate(request) {
            context = request.messages.filter(({ role }) => role === "user").map(({ content }) => content ?? "").join("\n");
            return { finishReason: "stop", content: "Observed.", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      const feed = new EventEmitter();
      const unsubscribe = handle.observer.subscribe((event) => {
        if (["observation_ingested", "observation_ingest_failed", "observation_rejected"].includes(event.kind)) {
          feed.emit("ingested", event);
        }
      });
      try {
        const ingest = async (name: string, value: WorldPropertyValue | { retract: string }, options: {
          entityId?: string; namespace?: string; observedAt?: number; origin?: "observed" | "reported";
        } = {}) => {
          now += 100;
          const address = { worldId: WORLD.worldId, generation: WORLD.generation };
          const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
          const ingested = once(feed, "ingested", { signal: AbortSignal.timeout(5_000) });
          assert.ok(receive);
          const observationId = `plot-${name}-${now}`;
          receive({ world, observations: [{
            observationId, world, origin: options.origin ?? "observed",
            observedAt: options.observedAt, assertedAt: options.origin === "reported" ? now : undefined,
            recordedAt: now, sourceSequence: now,
            source: { kind: options.origin === "reported" ? "adapter_report" : "direct_observation", sourceId: "gridworld", recordedAt: now },
            evidenceRefs: [],
            subject: { ...address, kind: "entity", entityId: options.entityId ?? "agent" },
            property: { namespace: options.namespace ?? "gridworld", name },
            ...("retract" in value ? { kind: "retraction" as const, targetObservationId: value.retract } : { kind: "assertion" as const, value }),
          }] });
          const [event] = await ingested as [SessionObserverEvent];
          assert.equal(event.kind, "observation_ingested", JSON.stringify(event.payload));
          const { result } = event.payload as { result: WorldIngestionResult };
          assert.equal(result.results[0]?.status, "accepted", observationId);
          return observationId;
        };
        const ingestPosition = (x: number) => ingest("position", {
          type: "json", schemaId: "position-v1", value: { x, y: 1, z: 0.5 },
        });
        await workspaceStore.create({
          sessionId: handle.sessionId, goal: "Defend the approach", horizon: "stage", goalKind: "combat",
          checklist: ["Observe the approach"],
        });
        const previousWorkspaces = await workspaceStore.list(handle.sessionId);
        const activeWorkspace = await workspaceStore.getActive(handle.sessionId);
        assert.equal(activeWorkspace?.goalKind, "combat");
        await agendaStore.add([{ text: "Survey the boundary." }]);
        const previousAgenda = await agendaStore.list({ status: "all" });
        const signal = /\[signal:blueprint:cultivation\] from spatial_blueprint_cultivation \(observation, current, source\)/;
        const focus = /\[state:summary\][^\n]*\n(?:[^\n]+\n)*?(Cultivated plot fact:[^\n]*)/;
        const read = async () => {
          const result = await handle.runtime.run({ trigger: { type: "user_input", content: "Check observations." } });
          assert.equal(result.status, "completed", result.endReason);
          return context;
        };
        const waitFor = async (evidence: RegExp) => {
          const deadline = AbortSignal.timeout(1_500);
          while (!evidence.test(await read()) && !deadline.aborted) await delay(10);
          assert.match(context, evidence);
        };

        await ingestPosition(1.5);
        await waitFor(/mature 3 \(grain x3\)/);
        assert.match(context, signal);
        assert.doesNotMatch(context, focus, "mature crops alone stay out of combat focus");

        harvested = true;
        now += 15_001;
        await waitFor(/Observed completed blueprint plot state:[^\n]*minor missing solid cells 1.*post@\(14,0,12\)/);
        assert.match(context, signal);
        assert.match(context, /tilled 5\/5, bare 2 \(bed; 2 within reach; \(1,0,0\), \(0,0,0\)\), mature 1 \(grain x1\), growing 1, unverified 1/);
        assert.match(context, /Factual facility state only; replanting bare substrate cells, harvesting mature crops, restoring minor missing cells, setDetour, or context__agenda is optional\./);
        const focusLine = context.match(focus)?.[1];
        assert.match(focusLine ?? "", /bare 2.*\(1,0,0\).*post@\(14,0,12\)/);
        assert.ok(focusLine && focusLine.length <= 320);
        assert.doesNotMatch(context, /\[signal:blueprint:integrity\]/);

        growing = false;
        now += 15_001;
        const full = /Observed completed blueprint plot state:[^\n]*/;
        await waitFor(/Observed completed blueprint plot state:[^\n]*mature 2 \(grain x2\)/);
        const stock = /carried plantables: ([^.\n]+)/;
        const assertStock = (signalStock: string | undefined, focusStock: string | undefined, label: string) => {
          const signalLine = context.match(full)?.[0];
          const plotFact = context.match(focus)?.[1];
          assert.ok(signalLine && plotFact, label);
          assert.deepEqual([signalLine.match(stock)?.[1], plotFact.match(stock)?.[1]], [signalStock, focusStock], label);
        };
        await ingest("pack", {
          type: "json", schemaId: "pack-v1", value: [
            { item: "pip", count: 4 }, { item: "flora:bud", count: 7 }, { item: "spore", count: 4 }, { item: "kernel", count: 4 },
          ],
        }, { origin: "reported" });
        const carried = "flora:bud x7, kernel x4, spore x4, pip x4";
        await read();
        assertStock(carried, carried, "fresh self inventory on both surfaces");
        const ranked = new Map([["pip", 5], ["spore", 5], ["flora:bud", 8], ["kernel", 5], ["other", 99]]);
        const reported = new Map([["spore", 3]]);
        const partial = new Map([["pip", 2]]);
        for (const [label, facts, expected] of [
          ["observed, ranked and filtered", { assetCounts: ranked, reportedAssetCounts: reported, partialAssetCounts: partial },
            "flora:bud x8, kernel x5, spore x5, pip x5"],
          ["reported before partial", { reportedAssetCounts: reported, partialAssetCounts: partial }, "spore x3"],
          ["partial", { partialAssetCounts: partial }, "pip x2"],
          ["observed zero", { assetCounts: new Map([["kernel", 0]]), reportedAssetCounts: reported }, undefined],
        ] as const) {
          baseFacts = facts;
          await read();
          const signalLine = context.match(full)?.[0] ?? "";
          const plotFact = context.match(focus)?.[1] ?? "";
          // Unverified standing crop (i=4) suppresses the false "(no crops regenerating)" claim.
          assert.match(signalLine, /growing 0, unverified 1/, label);
          assert.doesNotMatch(signalLine, /no crops regenerating/, label);
          assert.match(plotFact, /growing 0, unverified 1/, label);
          assert.doesNotMatch(plotFact, /no crops regenerating/, label);
          assertStock(carried, expected, label);
        }
        baseFacts = undefined;
        const otherStock = { type: "string", value: "kernel x99" } as const;
        for (const [label, field, options] of [
          ["another entity", "pack", { entityId: "neighbor" }],
          ["another namespace", "pack", { namespace: "other" }],
          ["undeclared inventory name", "inventory", {}],
          ["older observation", "pack", { observedAt: now - 1 }],
        ] as const) {
          await ingest(field, otherStock, options);
          await read();
          assertStock(carried, carried, label);
        }
        offlineHistoryAvailable = false;
        await read();
        assertStock(undefined, undefined, "unavailable offline history leaves stock unverified");
        offlineHistoryAvailable = true;
        offlineSince = now;
        await read();
        assertStock(undefined, undefined, "an offline gap invalidates retained counts without another inventory update");
        for (const [label, value, observedAt, expected] of [
          ["before the offline boundary", otherStock, offlineSince - 1, undefined],
          ["at the offline boundary", otherStock, offlineSince, undefined],
          ["payload from a prior session", { type: "json", schemaId: "pack-v1", value: { kernel: 99, fromPriorSession: true } }, undefined, undefined],
          ["payload marked stale", { type: "json", schemaId: "pack-v1", value: { kernel: 99, stale: true } }, undefined, undefined],
          ["fresh after reconnect", { type: "string", value: "kernel x3" }, undefined, "kernel x3"],
          ["unknown inventory", { type: "json", schemaId: "pack-v1", value: null }, undefined, undefined],
          ["late reading superseded by unknown inventory", otherStock, offlineSince + 1, undefined],
          ["observed count map", { type: "json", schemaId: "pack-v1", value: { pip: 1 } }, undefined, "pip x1"],
          ["six most numerous of seven carried plantables", { type: "json", schemaId: "pack-v1",
            value: { pip: 1, "flora:bud": 7, spore: 4, kernel: 5, sprig: 3, bulb: 2, nut: 6 } }, undefined,
            "flora:bud x7, nut x6, kernel x5, spore x4, sprig x3, bulb x2"],
          ["non-inventory scalar", { type: "number", value: 9 }, undefined, undefined],
          ["partial inventory", { type: "json", schemaId: "pack-v1", value: [{ item: "spore", count: 2 }, {}] }, undefined, "spore x2"],
          ["zero matching stock", { type: "string", value: "kernel x0, other x4" }, undefined, undefined],
        ] as const) {
          await ingest("pack", value, { observedAt });
          await read();
          assertStock(expected, expected, label);
        }
        nextOfflineRead = new Promise<number>((resolve) => feed.once("offlineBoundary", resolve));
        const firstReading = await ingest("pack", otherStock);
        const firstObservedAt = now;
        const latestReading = await ingest("pack", { type: "string", value: "kernel x6" });
        feed.emit("offlineBoundary", firstObservedAt);
        await read();
        assertStock("kernel x6", "kernel x6", "delayed verification cannot clear a newer reading");
        for (const [label, retract, expected] of [
          ["retract superseded inventory", firstReading, "kernel x6"],
          ["retract current inventory", latestReading, undefined],
        ] as const) {
          await ingest("pack", { retract });
          await read();
          assertStock(expected, expected, label);
        }
        await ingest("pack", otherStock);
        now += 300_001;
        await ingestPosition(1.5);
        await read();
        assertStock(undefined, undefined, "new position cannot refresh old inventory");
        await ingest("pack", otherStock);
        bareAfterHarvest = 0;
        baseFacts = { assetCounts: ranked };
        now += 15_001;
        await waitFor(/Observed completed blueprint plot state:[^\n]*bare 0/);
        for (const line of [context.match(full)?.[0], context.match(focus)?.[1]]) {
          assert.match(line ?? "", /growing 0, unverified 1/);
          assert.doesNotMatch(line!, stock);
        }

        await ingestPosition(26);
        assert.match(await read(), focus, "the 12-cell visibility boundary is inclusive");
        await ingestPosition(27);
        assert.match(await read(), signal);
        assert.doesNotMatch(context, focus);
        await ingestPosition(1.5);
        now += 300_001;
        assert.doesNotMatch(await read(), signal, "a stale actor position hides the observation");
        assert.doesNotMatch(context, focus);
        await ingestPosition(1.5);
        ready = false;
        assert.doesNotMatch(await read(), signal, "a disconnected host hides the observation");
        assert.doesNotMatch(context, focus);
        const currentWorkspace = await workspaceStore.getActive(handle.sessionId);
        assert.deepEqual(currentWorkspace, activeWorkspace);
        assert.deepEqual(await workspaceStore.list(handle.sessionId), previousWorkspaces);
        assert.equal(currentWorkspace?.detour, undefined);
        assert.deepEqual(await agendaStore.list({ status: "all" }), previousAgenda);
        assert.deepEqual(await blueprints.list(), previousBlueprints);
      } finally {
        unsubscribe();
        await handle.close();
      }
    });
  });

  it("shows rehydrated integrity and prioritizes bare cultivation beside completed facilities without creating work", async (t) => {
    for (const [label, includeNursery, maxInputTokens] of [
      ["adjacent building maintenance", false, 32_000],
      ["a closer mature plot also has minor damage", true, 64_000],
    ] as const) await t.test(label, () => withRuntime(async (input) => {
      const sites = [["annex", 1, 0, 5], ["nursery", 2, 4, 5], ["plot", 8, 4, 8]] as const;
      const records = sites.filter(([id]) => includeNursery || id !== "nursery").map(([blueprintId, x, beds, total]) => {
        const cells = Array.from({ length: total }, (_, z) => ({ x, y: 0, z, expect: z < beds ? "bed" : "post" }));
        const lifecycle = blueprintId === "plot"
          ? { status: "in_progress" as const, statusReason: "Observed structural damage: four missing posts" }
          : { status: "completed" as const };
        return { blueprintId, title: blueprintId, revision: 1, spaceId: "space-a", updatedAt: 50,
          cells, ...buildBlueprintMetadata(cells), ...lifecycle };
      });
      const directory = join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints");
      const blueprints = createDirectorySpatialBlueprintStore(directory);
      for (const record of records) await blueprints.save(record);
      const observations = records.flatMap(({ blueprintId, cells }) => cells.flatMap(({ x, y, z, expect }) => [
        { x, y, z, status: "observed", actual: z >= 4 ? "empty" : expect, empty: z >= 4 },
        ...(expect === "bed" ? [{ x, y: 1, z, status: "observed", actual: blueprintId === "plot" ? "empty" : "grain",
          empty: blueprintId === "plot" }] : []),
      ]));
      const host: GameAdapterHost = Object.create(input.host);
      host.readEnvironmentIdentity = async () => ({ ...(await input.host.readEnvironmentIdentity()), dimension: "space-a",
        stateSnapshot: { selfSubject: { kind: "entity", id: "agent" }, fields: { position: "gridworld:position" } },
      });
      host.observeSpatialRegion = async ({ min, max }) => observations.filter(({ x, y, z }) =>
        x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z);
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      host.subscribeObservations = (listener) => { receive = listener; return () => { receive = undefined; }; };
      const clock = () => 10_000;
      const workspace = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence(), clock });
      const agenda = createAgendaStore({ clock });
      const start = t.mock.method(input.stores.l4, "start");
      let context = "";
      const handle = await createSessionRuntime({
        ...input, host, leaseManager: createLeaseManager(host), clock,
        module: { ...input.module, blueprintDesign: { domainId: "test.geometry", representation: "voxel-3d",
          designPrompt: "Beds support crops.", cultivationRules: { substrateLabels: ["bed"], crops: [{ crop: "grain", plantWith: "kernel" }] } } },
        profiles: { ...input.profiles, fast: { ...input.profiles.fast,
          context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens } } } },
        contextState: { enabled: true, workspace: { store: workspace }, agenda: { store: agenda } },
        model: { id: "observer", async generate(request) {
          context = request.messages.filter(({ role }) => role === "user").map(({ content }) => content).join("\n");
          return { finishReason: "stop", content: "Observed.", metadata: { providerId: "observer", model: request.model } };
        } },
      });
      const events = new EventEmitter();
      const stop = handle.observer.subscribe(({ kind }) => { if (kind === "observation_ingested") events.emit("position"); });
      try {
        const active = await workspace.create({ sessionId: handle.sessionId, horizon: "stage", goalKind: "combat", goal: "Watch the entry",
          checklist: ["Observe the approach"] });
        await agenda.add([{ text: "Survey the boundary." }]);
        const beforeWorkspaces = await workspace.list(handle.sessionId);
        const beforeAgenda = await agenda.list({ status: "all" });
        const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld", gameId: "gridworld" };
        const seen = once(events, "position", { signal: AbortSignal.timeout(2_000) });
        assert.ok(receive);
        receive({ world, observations: [{
          observationId: "plot-position", kind: "assertion", world, origin: "observed", observedAt: clock(), recordedAt: clock(),
          source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: clock() }, evidenceRefs: [],
          subject: { worldId: WORLD.worldId, kind: "entity", entityId: "agent" }, property: { namespace: "gridworld", name: "position" },
          value: { type: "json", schemaId: "position-v1", value: { x: 0, y: 1, z: 0 } },
        }] });
        await seen;
        const deadline = AbortSignal.timeout(2_000);
        do {
          const result = await handle.runtime.run({ trigger: { type: "user_input", content: "Check observations." } });
          assert.equal(result.status, "completed", result.endReason);
          if (context.includes("[signal:blueprint:integrity]") && context.includes("[signal:blueprint:cultivation]")) break;
          await delay(10);
        } while (!deadline.aborted);
        assert.match(context, /\[signal:blueprint:integrity\][^\n]*\nObserved structural damage\. plot "plot" reopened\. 4\/8 solid cells breached/);
        assert.match(context, /\[signal:blueprint:cultivation\][^\n]*\nObserved blueprint plot state: [^\n]*plot "plot": tilled 4\/4, bare 4/);
        assert.match(context, /annex "annex": minor missing solid cells 1 at post@\(1,0,4\)/);
        if (includeNursery) assert.match(context, /nursery "nursery": tilled 4\/4, bare 0, mature 4[^\n]*minor missing solid cells 1/);
        assert.match(context, /\[state:summary\][^\n]*\n(?:[^\n]+\n)*?Cultivated plot fact: plot: bare 4/);
        assert.doesNotMatch(context, /^Facility maintenance fact:/m);
        assert.equal(start.mock.callCount(), 0, "observations never start a skill");
        assert.deepEqual(await workspace.getActive(handle.sessionId), active, "the stage, checklist and detour are preserved");
        assert.deepEqual(await workspace.list(handle.sessionId), beforeWorkspaces);
        assert.deepEqual(await agenda.list({ status: "all" }), beforeAgenda);
        assert.deepEqual(await createDirectorySpatialBlueprintStore(directory).list(), records);
      } finally {
        stop();
        await handle.close();
      }
    }));
  });

  it("gates blueprint integrity and active tail signals by space, proximity, freshness, and readiness without creating work", async (t) => {
    await withRuntime(async (input) => {
      let now = 10_000;
      let ready = true;
      let dimension = "room-a";
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      const sites = [
        { id: "west-frame", title: "West frame", x: 0, spaceId: "room-a" },
        { id: "east-frame", title: "East frame", x: 18, spaceId: "room-a" },
      ] as const;
      const directory = join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints");
      const blueprints = createDirectorySpatialBlueprintStore(directory);
      for (const { id, title, x, spaceId } of sites) {
        const cells = [{ x, y: 0, z: 0, expect: "panel" }];
        await blueprints.save({
          blueprintId: id, title, revision: 1, status: "in_progress", spaceId,
          statusReason: "Observed structural damage: 1/1 intact solid cells breached (0.0% intact; missing panel x1)",
          updatedAt: now, cells, ...buildBlueprintMetadata(cells),
          progress: {
            blueprintId: id, revision: 1, status: "in_progress", updatedAt: now,
            statusReason: "Observed structural damage: 1/1 intact solid cells breached (0.0% intact; missing panel x1)",
            totalCells: 1, matchedCells: 0, missingCells: 1, misplacedCells: 0, unobservedCells: 0,
            observedCellStatuses: { [`${x},0,0`]: "missing" },
            completionBaseline: { completedAt: 1, intactSolidKeys: [`${x},0,0`], matchedSolidCount: 1, toleratedWrongMaterialCount: 0, toleratedOccupiedEmptyCount: 0 },
          },
        });
      }
      const workspaceStore = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence(), clock: () => now });
      const agendaStore = createAgendaStore({ clock: () => now });
      const start = t.mock.method(input.stores.l4, "start");
      const host: GameAdapterHost = Object.create(input.host);
      host.readHealth = () => ({ state: ready ? "ready" : "disconnected", since: now });
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        dimension,
        stateSnapshot: {
          selfSubject: { kind: "entity", id: "agent" },
          fields: { position: "gridworld:position", dimension: "gridworld:dimension" },
        },
      });
      host.subscribeObservations = (listener) => { receive = listener; return () => { receive = undefined; }; };
      host.observeSpatialRegion = async ({ min, max }) => dimension !== "room-a" ? [] : sites.flatMap(({ x }) =>
        x >= min.x && x <= max.x && 0 >= min.y && 0 <= max.y ? [{ x, y: 0, z: 0, status: "observed" as const, actual: "empty", empty: true }] : []
      );
      let context = "";
      const handle = await createSessionRuntime({
        ...input, module: withBlueprintModule(input.module), host, leaseManager: createLeaseManager(host), clock: () => now, lease: { ttlMs: 600_000 },
        profiles: {
          ...input.profiles,
          fast: { ...input.profiles.fast, context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 64_000 } } },
        },
        contextState: { enabled: true, workspace: { store: workspaceStore }, agenda: { store: agendaStore } },
        model: {
          id: "proximity-integrity-observer",
          async generate(request) {
            context = request.messages.filter(({ role }) => role === "user").map(({ content }) => content ?? "").join("\n");
            return { finishReason: "stop", content: "Observed.", metadata: { providerId: "observer", model: request.model } };
          },
        },
      });
      const events = new EventEmitter();
      const stop = handle.observer.subscribe(({ kind }) => { if (kind === "observation_ingested") events.emit("ingested"); });
      try {
        const active = await workspaceStore.create({
          sessionId: handle.sessionId, horizon: "stage", goal: "Explore the frontier", checklist: ["Survey distant ridge"],
        });
        await agendaStore.add([{ text: "Review frontier findings." }]);
        const beforeWorkspaces = await workspaceStore.list(handle.sessionId);
        const beforeAgenda = await agendaStore.list({ status: "all" });
        const ingest = async (property: string, value: string | { readonly x: number; readonly y: number; readonly z: number }) => {
          now += 100;
          const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld", gameId: "gridworld" };
          const seen = once(events, "ingested", { signal: AbortSignal.timeout(2_000) });
          assert.ok(receive);
          receive({
            world,
            observations: [{
              observationId: `prox-${now}`, kind: "assertion", world, origin: "observed", observedAt: now, recordedAt: now,
              source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now }, evidenceRefs: [],
              subject: { worldId: WORLD.worldId, generation: WORLD.generation, kind: "entity", entityId: "agent" },
              property: { namespace: "gridworld", name: property },
              value: typeof value === "string" ? { type: "string", value } : { type: "json", schemaId: "position-v1", value },
            }],
          });
          await seen;
        };
        const read = async () => {
          const res = await handle.runtime.run({ trigger: { type: "user_input", content: "Check nearby blueprints." } });
          assert.equal(res.status, "completed", res.endReason);
          return context;
        };

        await ingest("position", { x: 16, y: 0, z: 0 });
        const deadline = AbortSignal.timeout(2_000);
        while (!context.includes("[signal:blueprint:integrity]") && !deadline.aborted) {
          await read();
          if (!context.includes("[signal:blueprint:integrity]")) await delay(10);
        }
        assert.match(context, /\[signal:blueprint:integrity\][\s\S]*east-frame "East frame" reopened[\s\S]*west-frame "West frame" reopened/, "nearest damaged blueprint ranks first");
        assert.match(context, /\[signal:blueprint:active\][\s\S]*east-frame \[in_progress\]/);

        for (const [label, step] of [
          ["beyond horizontal range", async () => ingest("position", { x: 51, y: 0, z: 0 })],
          ["beyond vertical range", async () => ingest("position", { x: 18, y: -17, z: 0 })],
          ["other dimension", async () => {
            dimension = "room-b";
            await ingest("dimension", "room-b");
            await ingest("position", { x: 18, y: 0, z: 0 });
          }],
          ["stale position", async () => {
            dimension = "room-a";
            await ingest("dimension", "room-a");
            await ingest("position", { x: 18, y: 0, z: 0 });
            now += 300_001;
          }],
          ["disconnected host", async () => {
            await ingest("position", { x: 18, y: 0, z: 0 });
            ready = false;
          }],
        ] as const) {
          await step();
          const prompt = await read();
          assert.doesNotMatch(prompt, /\[signal:blueprint:integrity\]/, `integrity suppressed: ${label}`);
          assert.doesNotMatch(prompt, /\[signal:blueprint:active\]/, `active suppressed: ${label}`);
        }

        ready = true;
        await ingest("position", { x: 0, y: 0, z: 0 });
        const returned = await read();
        assert.match(returned, /\[signal:blueprint:integrity\][\s\S]*west-frame "West frame" reopened[\s\S]*east-frame "East frame" reopened/, "returning near west-frame restores and re-ranks signals");
        assert.match(returned, /\[signal:blueprint:active\][\s\S]*west-frame \[in_progress\]/);
        assert.equal(start.mock.callCount(), 0, "proximity signals never start skills");
        assert.deepEqual(await workspaceStore.getActive(handle.sessionId), active);
        assert.deepEqual(await workspaceStore.list(handle.sessionId), beforeWorkspaces);
        assert.deepEqual(await agendaStore.list({ status: "all" }), beforeAgenda);
      } finally {
        stop();
        await handle.close();
      }
    });
  });

  it("reports facility maintenance and clearance degradation without dispatching work or changing the workspace", async (t) => {
    for (const hasSubstrate of [false, true]) await withRuntime(async (input) => {
      let now = 10_000;
      let blocked = 1;
      let missing = 0;
      const cells = Array.from({ length: 10 }, (_, x) => ({
        x, y: 0, z: 0, expect: hasSubstrate && x === 7 ? "seedbed" : x < 8 ? "panel" : "empty",
      }));
      const blueprintId = "passage";
      const directory = join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints");
      const blueprints = createDirectorySpatialBlueprintStore(directory);
      await blueprints.save({ blueprintId, title: "Passage", revision: 1, status: "completed", spaceId: "room-a",
        updatedAt: 1, cells, ...buildBlueprintMetadata(cells) });
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      const host: GameAdapterHost = Object.create(input.host);
      host.readEnvironmentIdentity = async () => ({ ...(await input.host.readEnvironmentIdentity()), dimension: "room-a",
        stateSnapshot: { selfSubject: { kind: "entity", id: "agent" }, fields: { position: "gridworld:position" } },
      });
      host.subscribeObservations = (listener) => { receive = listener; return () => { receive = undefined; }; };
      host.observeSpatialRegion = async () => cells.map((c) => {
        const actual = c.x < missing ? "empty" : c.x >= 8 && c.x < 8 + blocked ? "rubble" : c.expect;
        return { ...c, status: "observed", actual, empty: actual === "empty" };
      });
      const workspaces = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence(), clock: () => now });
      const agenda = createAgendaStore({ clock: () => now });
      const start = t.mock.method(input.stores.l4, "start");
      let context = "";
      const handle = await createSessionRuntime({ ...input, host, leaseManager: createLeaseManager(host), clock: () => now,
        module: { ...input.module, blueprintDesign: { domainId: "test.geometry", representation: "voxel-3d",
          designPrompt: "A seedbed supports crops.", cultivationRules: { substrateLabels: ["seedbed"], crops: [] } } },
        profiles: { ...input.profiles, fast: { ...input.profiles.fast,
          context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 } } } },
        lease: { ttlMs: 600_000 }, contextState: { enabled: true, workspace: { store: workspaces }, agenda: { store: agenda } },
        model: { id: "observer", async generate(request) {
          context = request.messages.filter(({ role }) => role === "user").map(({ content }) => content).join("\n");
          return { finishReason: "stop", content: "Observed.", metadata: { providerId: "observer", model: request.model } };
        } },
      });
      const ingested = new EventEmitter();
      const dispatched: string[] = [];
      const stop = handle.observer.subscribe((event) => {
        if (event.kind === "observation_ingested") ingested.emit("position");
        if (event.kind.startsWith("execution:") || event.kind.startsWith("tool:")) dispatched.push(event.kind);
      });
      try {
        await workspaces.create({ sessionId: handle.sessionId, horizon: "stage", goalKind: "combat", goal: "Watch the entry",
          checklist: ["Observe the approach"] });
        const before = await workspaces.list(handle.sessionId);
        const beforeAgenda = await agenda.list({ status: "all" });
        const address = { worldId: WORLD.worldId, generation: WORLD.generation };
        const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
        const seen = once(ingested, "position", { signal: AbortSignal.timeout(2_000) });
        receive!({ world, observations: [{
          observationId: "entry-position", kind: "assertion", world, origin: "observed", observedAt: now, recordedAt: now,
          source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now }, evidenceRefs: [],
          subject: { ...address, kind: "entity", entityId: "agent" }, property: { namespace: "gridworld", name: "position" },
          value: { type: "json", schemaId: "position-v1", value: { x: 8, y: 1, z: 0 } },
        }] });
        await seen;
        const readUntil = async (fact: string) => {
          const deadline = AbortSignal.timeout(2_000);
          do {
            const result = await handle.runtime.run({ trigger: { type: "user_input", content: "Inspect the passage." } });
            assert.equal(result.status, "completed", result.endReason);
            if (context.includes(fact)) return;
            await delay(10);
          } while (!deadline.aborted);
          assert.fail(`Missing fact: ${fact}\n${context}`);
        };
        for (const [count, detail] of [
          [0, "minor blocked clearance cells 1 at rubble@(8,0,0)"],
          [1, "minor missing solid cells 1 at panel@(0,0,0), minor blocked clearance cells 1 at rubble@(8,0,0)"],
        ] as const) {
          missing = count;
          now += 15_001;
          if (hasSubstrate) {
            await readUntil(`unverified 0, ${detail}.`);
            assert.match(context, /Observed completed blueprint plot state: passage "Passage": tilled 1\/1/);
            assert.ok(context.includes(`Cultivated plot fact: passage: bare 0, ${detail}, tilled 1/1`), context);
          } else {
            await readUntil(`Observed completed blueprint maintenance state: passage "Passage": ${detail}. ` +
              "Factual facility state only; restoring minor missing or blocked cells, setDetour, or context__agenda is optional.");
            assert.ok(context.includes(`Facility maintenance fact: passage: ${detail}.`), context);
            assert.doesNotMatch(context, /tilled 0\/0|bare 0|mature 0|growing 0|unverified 0|Cultivated plot fact:/);
          }
          assert.equal((await createDirectorySpatialBlueprintStore(directory).get(blueprintId))?.status, "completed");
        }
        missing = hasSubstrate ? 4 : 0;
        blocked = 2;
        now += 15_001;
        if (hasSubstrate) {
          await readUntil("Observed structural damage and clearance obstruction.");
          assert.match(context, /4\/8 solid cells breached \(50\.0% intact\)\. Missing panel x4\. 2 required empty cell\(s\) blocked \(rubble x2\)\. Example affected cells: \(0,0,0\)/);
        } else {
          await readUntil("Observed clearance obstruction.");
          assert.match(context, /2 required empty cell\(s\) blocked \(rubble x2\) at e\.g\. \(8,0,0\), \(9,0,0\)\./);
        }
        assert.match(context, /You can repair with next_batch or retire with abandon\./);
        assert.doesNotMatch(context, /Observed structural damage\.|Observed completed blueprint maintenance state:/);
        assert.partialDeepStrictEqual(await createDirectorySpatialBlueprintStore(directory).get(blueprintId), {
          status: "in_progress", progress: { misplacedCells: 2 }, cells,
        });
        assert.deepEqual(await workspaces.list(handle.sessionId), before, "patrol preserves the goal, checklist, and detour");
        assert.deepEqual(await agenda.list({ status: "all" }), beforeAgenda);
        assert.deepEqual(dispatched, [], "observations never dispatch gameplay actions");
        assert.equal(start.mock.callCount(), 0, "patrol and maintenance facts never start a skill");
      } finally {
        stop();
        await handle.close();
      }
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

  it("resolves each spatial window with the live dimension and spatial epoch, retaining the last known identity on failure", async () => {
    await withRuntime(
      async (input) => {
        let step = 0;
        const targets: Array<[string | undefined, string]> = [];
        const windows = new Set<string>();
        const baseFacts = input.host.spatialFacts!;
        const host: GameAdapterHost = Object.create(input.host);
        host.readEnvironmentIdentity = async () => {
          if (step === 4) throw new Error("identity temporarily unavailable");
          const facts = await input.host.readEnvironmentIdentity();
          return {
            ...facts, sourceEpoch: "event-epoch", spatialSourceEpoch: facts.sourceEpoch,
            dimension: step === 3 ? "unknown" : step >= 2 ? "lower_realm" : "overworld",
          };
        };
        Object.defineProperty(host, "spatialFacts", {
          value: {
            describe: baseFacts.describe.bind(baseFacts),
            validateRefs: baseFacts.validateRefs.bind(baseFacts),
            async readWindow(
              request: Parameters<typeof baseFacts.readWindow>[0],
              context: Parameters<typeof baseFacts.readWindow>[1],
            ) {
              if (request.target.kind === "metric-window") {
                windows.add(`${request.target.bounds.min[0]} ${request.scope.spaceId} ${request.scope.sourceEpoch}`);
              }
              return baseFacts.readWindow(request, context);
            },
          },
        });
        const initialSpatial = {
          sourceProviderId: "gridworld.spatial",
          space: GRIDWORLD_SPATIAL_SPACE,
          target: {
            kind: "metric-window" as const,
            bounds: {
              kind: "bounds-3d" as const,
              frameRef: GRIDWORLD_SPATIAL_FRAME,
              min: [0, 0, 0] as const,
              max: [2, 0, 2] as const,
            },
          },
        };
        let queriedStep = 0;
        const handle = await createSessionRuntime({
          ...input,
          spatial: initialSpatial,
          host,
          leaseManager: createLeaseManager(host),
          module: {
            ...input.module,
            spatialFor: ({ dimension, environment }) => {
              targets.push([dimension, environment.sourceEpoch]);
              return {
                ...initialSpatial,
                target: {
                  kind: "metric-window",
                  bounds: {
                    kind: "bounds-3d", frameRef: GRIDWORLD_SPATIAL_FRAME,
                    min: [step, 0, 0], max: [step + 2, 0, 2],
                  },
                },
              };
            },
          },
          model: {
            id: "fake",
            async generate() {
              if (queriedStep !== step) {
                queriedStep = step;
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: `spatial-q-${step}`,
                      name: "resource__query",
                      arguments: { source: "spatial", query: "scan" },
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
          },
        });
        try {
          for (const next of [1, 2, 3, 4]) {
            step = next;
            if (step === 2) await input.host.reconnect!();
            await handle.runtime.run({ trigger: { type: "user_input", content: "scan the current window" } });
          }
          assert.deepEqual(targets, [
            ["overworld", "epoch-gridworld-1"], ["lower_realm", "epoch-gridworld-1+reconnect"],
            ["lower_realm", "epoch-gridworld-1+reconnect"], ["lower_realm", "epoch-gridworld-1+reconnect"],
          ]);
          assert.deepEqual([...windows], [
            "1 overworld epoch-gridworld-1", "2 lower_realm epoch-gridworld-1+reconnect",
            "3 lower_realm epoch-gridworld-1+reconnect", "4 lower_realm epoch-gridworld-1+reconnect",
          ]);
        } finally {
          await handle.close();
        }
      },
      { ...WORLD, generation: "default" }
    );
  });

  it("allows synthetic SEQUENCE_NAMESPACE in session grants while still denying ungranted step namespaces", async () => {
    const { createSessionGrantAuthority } = await import("@ludensagent/composition/grants");
    const { SEQUENCE_NAMESPACE } = await import("@ludensagent/capabilities/resolution");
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
      const toolResults: string[] = [];
      const guides: string[] = [];
      let systemPrompt = "";
      const contextStateMod = await import("@ludensagent/core/context-state");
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
        module: withBlueprintModule(input.module),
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
                maxInputTokens: 40_000,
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
            if (seenByCall.length === 2) {
              for (const msg of request.messages) {
                if (msg.role === "tool") {
                  toolResults.push(`${msg.toolCallId}:${msg.content}`);
                }
              }
            }
            if (seenByCall.length === 1) {
              systemPrompt = request.messages.find((message) => message.role === "system")?.content ?? "";
              for (const message of request.messages) {
                if (typeof message.content === "string") {
                  guides.push(...message.content.split("\n").filter((line) => /^\[(workspace-planning|memory-access|spatial-blueprint)@/.test(line)));
                }
              }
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
        assert.match(systemPrompt, /delegate layout geometry and phased build planning to blueprint__design/);
        assert.match(systemPrompt, /access stairs\/ramps\/bridges\/landing pads/);
        assert.match(systemPrompt, /active workspace goal and checklist.*explicit reason/);
        assert.ok(seenByCall[0]!.length <= 48);
        const planning = guides.find((line) => line.startsWith("[workspace-planning@")) ?? "";
        const memory = guides.find((line) => line.startsWith("[memory-access@")) ?? "";
        const blueprint = guides.find((line) => line.startsWith("[spatial-blueprint@")) ?? "";
        assert.match(planning, /milestoneOps \(add, activate, mark_done, defer, drop\) and checklistOps/);
        assert.match(planning, /deferring a blocked milestone and adding an intermediate prerequisite milestone when capabilities or reserves prove insufficient/);
        assert.match(planning, /workspace\.needs.*carried.*remembered.*unverified/i);
        assert.match(planning, /anchors.*(?:route.*junction|junction.*route)/i);
        assert.match(memory, /memory__retire/);
        assert.ok(seenByCall[0]!.includes("memory__retire"), "memory__retire should be visible in preloaded memory-access tools");
        assert.match(memory, /load cognitive-learning \(cognitive__analyze\) on demand/);
        assert.match(planning, /optional goalKind.*exploration.*gathering.*construction.*production.*combat.*general/i);
        assert.match(planning, /Gathering burn-rate fact/);
        assert.match(planning, /Exploration drain fact/);
        assert.match(planning, /promoteToParent/);
        assert.match(memory, /optional goalKind.*exploration.*gathering.*construction.*production.*combat.*general/i);
        assert.match(blueprint, /^\[spatial-blueprint@[^\]]+\] blueprint__design\b/);
        assert.match(blueprint, /access stairs, ramps, bridges, portal\/anchor landing pads/);
        assert.match(blueprint, /Also fits compact temporary shelters, multi-layer walls\/roofs, and half-built sites.*already-placed cells reconcile as matched.*body-overlap.*support-face visibility.*roof-vantage limits/);
        assert.match(blueprint, /existing portal\/frame\/support blocks in siteBounds.*reconcile as matched.*structure and subgrade.*future damage patrol/);
        assert.match(blueprint, /Cultivated plots can declare irrigated substrate and empty overhead clearance without locking crop counts to current seeds\./);
        assert.match(blueprint, /Upkeep patrol tracks bare substrate, mature crops, and structural damage without restricting crop choice\./);
        assert.match(blueprint, /background without blocking ongoing actions.*notif\w*.*automatically.*completion/i);
        assert.match(blueprint, /observed site terrain.*game rules/i);
        assert.match(blueprint, /stepped.*stairs.*ramps.*2-cell overhead clearance.*1-cell tread.*1x1.*columns obstruct paths until cleared/i);
        assert.match(blueprint, /1[–-]2 cell margin.*pit depth.*siteBounds.*foundations.*doorways/i);
        assert.match(blueprint, /Observed open, low-relief ground reduces clearing and backfill volume on larger footprints\./);
        assert.match(blueprint, /multi-material 3D blueprint.*16,384 cells.*properties.*route\.phases/);
        assert.match(blueprint, /status.*list_jobs.*interrupted jobs/);
        assert.match(blueprint, /blueprint__plan.*next_batch.*default 8.*max 16.*\{support, face\}.*needsVantage.*materialProgress/);
        assert.match(blueprint, /remove temporary step-up supports or pillars in final cleanup.*re-observe and verify.*blueprint__plan\(operation:"reconcile"\).*misplacedCells: 0/i);
        assert.match(blueprint, /get_phase.*pause.*resume.*abandon.*delete/);
        assert.match(blueprint, /reconcile or next_batch reports canComplete: true.*operation:"complete".*isolated sealed or minor unreachable cells/);
        assert.doesNotMatch(blueprint, /\bdefine\b/);
        assert.doesNotMatch(blueprint, /synchronous call/i);
        assert.ok(
          seenByCall[0]?.includes("extra__note"),
          `call 1 missing preloaded extra__note in ${seenByCall[0]?.join(",")}`
        );
        for (const preloadedTool of [
          "skill__manage",
          "memory__record",
          "blueprint__design",
          "blueprint__plan",
        ]) {
          assert.ok(
            seenByCall[0]?.includes(preloadedTool),
            `call 1 missing preloaded ${preloadedTool} in ${seenByCall[0]?.join(",")}`
          );
        }
        assert.equal(
          seenByCall[0]?.includes("cognitive__analyze"),
          false,
          "cognitive__analyze should stay on-demand in cognitive-learning"
        );
        assert.equal(
          seenByCall[0]?.includes("learning__propose"),
          false,
          "learning__propose should stay on-demand in cognitive-learning"
        );
        for (const toolName of [
          "context__workspace",
          "context__commit",
          "cognitive__analyze",
          "learning__propose",
          "learning__review",
        ]) {
          assert.ok(
            seenByCall[1]?.includes(toolName),
            `call 2 missing on-demand ${toolName} in ${seenByCall[1]?.join(",")} | results=${toolResults.join(" ; ")}`
          );
        }
      } finally {
        await handle.close();
      }
    });
  });

  it("buildInstalledSkillResolver resolves unambiguous active names while rejecting ambiguous names and opaque handles", () => {
    const moveDescend = {
      namespace: "game.a",
      skillId: "move.descend",
      version: "1.0.0",
      contentHash: "sha256:aaa",
    };
    const dupA = {
      namespace: "game.a",
      skillId: "shared.act",
      version: "1.0.0",
      contentHash: "sha256:bbb",
    };
    const dupB = {
      namespace: "game.b",
      skillId: "shared.act",
      version: "1.0.0",
      contentHash: "sha256:ccc",
    };
    const ver1 = {
      namespace: "game.a",
      skillId: "versioned.act",
      version: "1.0.0",
      contentHash: "sha256:v1",
    };
    const ver2 = {
      namespace: "game.a",
      skillId: "versioned.act",
      version: "2.0.0",
      contentHash: "sha256:v2",
    };
    const resolve = buildInstalledSkillResolver([
      moveDescend,
      dupA,
      dupB,
      ver1,
      ver2,
    ]);
    assert.deepEqual(resolve("move.descend"), moveDescend);
    assert.deepEqual(resolve("move.descend@1.0.0"), moveDescend);
    assert.deepEqual(resolve("game.a/move.descend"), moveDescend);
    assert.deepEqual(resolve("game.a/move.descend@1.0.0"), moveDescend);
    assert.deepEqual(resolve("game.a/move.descend@1.0.0#sha256:aaa"), moveDescend);
    assert.equal(resolve("shared.act"), undefined, "ambiguous bare name must not resolve");
    assert.deepEqual(resolve("game.b/shared.act"), dupB);
    assert.equal(resolve("versioned.act"), undefined, "ambiguous multi-version bare name");
    assert.equal(resolve("game.a/versioned.act"), undefined, "ambiguous multi-version namespace/skillId");
    assert.deepEqual(resolve("versioned.act@2.0.0"), ver2);
    assert.deepEqual(resolve("game.a/versioned.act@2.0.0"), ver2);
    assert.deepEqual(resolve("game.a/versioned.act@2.0.0#sha256:v2"), ver2);
    assert.equal(resolve(""), undefined, "empty identifier must not resolve");
    assert.equal(resolve("sk_abcd_1"), undefined, "opaque skill handle stays session-local");
    assert.equal(resolve("doc_abcd_1"), undefined, "opaque doc handle must not resolve");
    assert.equal(resolve("cur_abcd_1"), undefined, "opaque cursor handle must not resolve");
    assert.equal(resolve("nonexistent.skill"), undefined);

    const shadowedCandidate = {
      namespace: "game.a",
      skillId: "move.descend",
      version: "1.1.0",
      contentHash: "sha256:bbb",
    };
    const resolveWithShadowed = buildInstalledSkillResolver([moveDescend], [shadowedCandidate]);
    assert.deepEqual(resolveWithShadowed("move.descend"), moveDescend);
    assert.deepEqual(resolveWithShadowed("game.a/move.descend"), moveDescend);
    assert.equal(resolveWithShadowed("game.a/move.descend@1.1.0"), undefined);
    assert.deepEqual(resolveWithShadowed("game.a/move.descend@1.1.0#sha256:bbb"), shadowedCandidate);
  });

  it("selects a bound current base registration for startup resolution and the prompt catalog", async () => {
    await withRuntime(async (input) => {
      const skill = GRIDWORLD_BASE_SKILLS.find((entry) => entry.skillId === "grid.move_step");
      assert.ok(skill);
      const definition = gridworldBaseDefinitionFor(skill.skillId);
      const historicalInput = gridworldBaseDefinitionFor("grid.pick").inputContract;
      const context = {
        actorId: "installer", source: "test", providerId: "gridworld-package",
        permissions: ["registry.read", "registry.base.register", "registry.evidence.validation", "registry.publish"],
        readableNamespaces: ["gridworld"],
      } as const;
      let currentRegistrationId: string | undefined;
      for (const [version, description, inputContract, implementationVersion, revision] of [
        ["1.0.1", "Historical movement description.", historicalInput, "0.0.1", 0],
        ["1.0.2", "Current movement description.", definition.inputContract, skill.implementationVersion, 3],
      ] as const) {
        const { ref } = await input.stores.registry.registerBase({
          definition: { ...definition, version, description, inputContract },
          providerRegistrationRevision: "r1",
          contract: definition.execution.contract,
          implementation: { bindingKey: skill.bindingKey, implementationId: skill.implementationId, implementationVersion },
          mutationId: version,
          expectedRevision: revision,
        }, context);
        await input.stores.registry.recordValidation({
          ref, validatorId: "fixture", validatorVersion: "1", status: "passed",
          mutationId: "validate-" + version, expectedRevision: revision + 1,
        }, context);
        await input.stores.registry.publish({
          target: { type: "base", ref }, mutationId: "publish-" + version, expectedRevision: revision + 2,
        }, context);
        if (version === "1.0.2") {
          const view = await input.stores.registry.getExact(ref, context);
          currentRegistrationId = view.baseRegistration?.registrationId;
          assert.ok(currentRegistrationId);
        }
      }
      assert.ok(currentRegistrationId);
      const registrationId = currentRegistrationId;
      const requests: ModelRequest[] = [];
      const handle = await createSessionRuntime({
        ...input,
        baseImplementations: {
          entries: input.baseImplementations.entries.map(entry => entry.identity.bindingKey === skill.bindingKey
            ? { ...entry, identity: { ...entry.identity, registrationId } }
            : entry),
        },
        model: {
          id: "fake",
          async generate(request) {
            requests.push(request);
            return { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      try {
        for (const [identifier, version] of [
          ["grid.move_step", "1.0.2"],
          ["gridworld/grid.move_step", "1.0.2"],
          ["grid.move_step@1.0.1", "1.0.1"],
        ] as const) {
          assert.equal(handle.resolveSkillHandle?.(identifier)?.version, version, identifier);
        }
        await handle.runtime.run({ trigger: { type: "user_input", content: "survey" } });
        const prompt = requests[0]?.messages[0]?.content ?? "";
        assert.match(prompt, /grid\.move_step\(target:str\): Current movement description/);
        assert.doesNotMatch(prompt, /Historical movement description|grid\.move_step\(item:str\)/);
      } finally {
        await handle.close();
      }
    });
  });

  it("resolves historical active skills only through version-qualified identifiers", () => {
    const old = { namespace: "game.a", skillId: "survey", version: "1.0.1", contentHash: "sha256:old" };
    const current = { ...old, version: "1.0.2", contentHash: "sha256:current" };
    const resolve = buildInstalledSkillResolver([current], [], [old]);
    for (const [identifier, expected] of [
      ["survey", current],
      ["game.a/survey", current],
      ["survey@1.0.1", old],
      ["game.a/survey@1.0.1", old],
      ["game.a/survey@1.0.1#sha256:old", old],
    ] as const) {
      assert.deepEqual(resolve(identifier), expected, identifier);
    }
  });

  for (const [root, delivery, status, expectedHint] of [
    ["candidate", "start", "completed", "exact"],
    ["candidate", "notice", "completed", "exact"],
    ["candidate", "short wait", "completed", "exact"],
    ["candidate", "live trial", "completed", "exact"],
    ["candidate", "start and notice", "completed", "exact"],
    ["candidate", "already hinted", "completed", "exact"],
    ["long display name", "start", "completed", "call"],
    ["long execution ID", "start", "completed", "compact"],
    ["execution ID exceeds hint budget", "start", "completed", "reference"],
    ["base", "start", "completed", "none"],
    ["base", "rich summary", "completed", "none"],
    ["base", "rich notice", "completed", "none"],
    ["base", "long travelled", "completed", "none"],
    ["base", "long measured", "completed", "none"],
    ["base", "subsecond", "completed", "none"],
    ["base", "short distance", "completed", "none"],
    ["base", "below thresholds", "completed", "none"],
    ["candidate", "measured replay", "completed", "exact"],
    ["candidate", "negative output", "completed", "none"],
    ["release", "start", "completed", "none"],
    ["published during trial", "notice", "completed", "none"],
    ["superseded during trial", "notice", "completed", "none"],
    ["unavailable registry", "start", "completed", "none"],
    ["sequence", "notice", "completed", "none"],
    ["candidate", "start", "failed", "none"],
    ["candidate", "rejected start", "failed", "none"],
    ["candidate", "start error", "failed", "none"],
    ["candidate", "short wait", "failed", "none"],
    ["candidate", "short wait", "cancelled", "none"],
    ["candidate", "notice", "cancelled", "none"],
    ["candidate", "start", "unknown", "none"],
  ] as const) {
    it(`trial promotion hint (${expectedHint}) for ${root} / ${delivery} / ${status}`, async (t) => {
      await withRuntime(async (input) => {
        const { registry } = input.stores;
        const base = await registerMoveStep(input.stores);
        const skillId = root === "long display name" ? "trial_step".repeat(150) : "grid.trial_step";
        // JSON escaping makes these valid execution IDs (<= 256 chars) exceed the hint budget.
        const executionIdOverride = root === "long execution ID" ? `exec_${"\u0001".repeat(250)}`
          : root === "execution ID exceeds hint budget" ? "\u0001".repeat(256) : undefined;
        const context = {
          actorId: "agent", source: "test", readableNamespaces: [base.namespace],
          permissions: [
            "registry.read", "registry.candidate.read", "registry.candidate.write",
            "registry.evidence.validation", "registry.evidence.trial", "registry.publish",
          ] as const,
        };
        const definition = {
          kind: "derived" as const, namespace: base.namespace, skillId, version: "1.0.0",
          description: "A single step for a live trial.",
          gameVersionRequirement: gridworldBaseDefinitionFor(base.skillId).gameVersionRequirement,
          inputContract: DERIVED_SKILL_CONTRACT_REF, outputContract: DERIVED_SKILL_CONTRACT_REF,
          dependencyRefs: [base], lineage: { relation: "derived-from" as const, sources: [base] },
          execution: {
            type: "derived" as const,
            artifact: {
              id: skillId, version: "1",
              content: JSON.stringify({
                format: "ludens.skill-ir", schemaVersion: 1,
                root: { type: "call", callId: "step", target: base, inputs: { target: { type: "literal", value: "east" } } },
                outputs: { skill: { type: "literal", value: skillId } },
              }),
            },
          },
        };
        const { ref } = await registry.createCandidate({
          definition, mutationId: "derive", expectedRevision: 0, changeSummary: "Create a step candidate.",
        }, context);
        const publish = async () => {
          await registry.recordValidation({
            ref, validatorId: "fixture", validatorVersion: "1", status: "passed", mutationId: "validate", expectedRevision: 1,
          }, context);
          await registry.recordTrial({
            ref, outcome: "observed", environment: { gameVersion: { scheme: "gridworld.semver", value: "1.0.0" } },
            mutationId: "previous-trial", expectedRevision: 2,
          }, context);
          await registry.publish({
            target: { type: "candidate", namespace: ref.namespace, skillId, candidateRevision: 1 },
            mutationId: "publish", expectedRevision: 3,
          }, context);
        };
        if (root === "release") await publish();
        const call: ToolCall = root === "sequence"
          ? { id: "run", name: "skill__sequence", arguments: { steps: [{ id: "step", skill: ref, inputs: {} }] } }
          : { id: "run", name: "skill__execute", arguments: {
              skill: root === "base" ? base : ref, inputs: root === "base" ? { target: "east" } : {},
            } };
        const hintsFor = (id: string) => ({
          exact: `Candidate trial completed for ${skillId}@1.0.0. To promote it to an active release, call skill__manage({ op: "promote_after_trial", payload: { executionId: ${JSON.stringify(id)} } }).`,
          call: `To promote this completed candidate, call skill__manage({ op: "promote_after_trial", payload: { executionId: ${JSON.stringify(id)} } }).`,
          compact: `Call skill__manage with op "promote_after_trial" and executionId ${JSON.stringify(id)}.`,
          reference: 'Call skill__manage with op "promote_after_trial" and the executionId from this result.',
        });
        const evidence = {
          completed: "Observed step.", failed: "Adapter reported failure.",
          cancelled: "Adapter confirmed cancellation.", unknown: "State unavailable.",
        }[status];
        const measured = root === "candidate" && (delivery === "start" || delivery === "notice" || delivery === "short wait" ||
          delivery === "measured replay" || delivery === "negative output") && status !== "unknown";
        const alreadyMeasured = root === "base" && delivery === "start";
        const richSummary = `spatial.query (coverage the_nether): ${"gap_sector ".repeat(128)}MAP_TAIL_MARKER`;
        const summary = delivery === "measured replay" ? `${"Observed step. ".repeat(130)}[elapsed=13s, travelled=26m]`
          : delivery === "long travelled" ? `${"Observed step. ".repeat(130)}travelled=12m)`
          : delivery === "long measured" ? `${"Observed step. ".repeat(130)}elapsed=5s, travelled=12m.`
          : delivery === "rich summary" || delivery === "rich notice" ? richSummary
          : alreadyMeasured ? `${evidence} [elapsed=8s, travelledDistance=14m]`
          : expectedHint === "exact" && delivery !== "short wait" ? "Observed step. ".repeat(132) : evidence;
        const events = new EventEmitter<{ lifecycle: [SkillExecutionLifecycleEvent]; wakeup: [] }>();
        let liveAdapter;
        if (delivery === "live trial") {
          const { baseRegistration } = await registry.getExact(base, context);
          assert.ok(baseRegistration);
          const baseImplementations = {
            entries: input.baseImplementations.entries.map((entry) =>
              entry.identity.bindingKey === baseRegistration.implementation.bindingKey
                ? { ...entry, identity: { ...entry.identity, registrationId: baseRegistration.registrationId } } : entry
            ),
          };
          const host = await input.module.createHost({
            connection: { seed: 0, tokenCount: 2 }, dataDir: join(input.stores.dataDir, "trial-adapter"),
            worldIdentity: input.world, baseImplementations,
          });
          liveAdapter = { host, leaseManager: createLeaseManager(host), baseImplementations };
        }
        let firstStatusRead = true;
        let materialRefForStatus: string | undefined;
        const measure = async (materialRef: string, executionId: string) => {
          const material = await input.stores.materialStore.get(materialRef);
          assert.ok(material);
          await input.stores.materialStore.update({ ...material, executionId, version: material.version + 1,
            report: { ...material.report, executionId, status, completeness: "complete", startedAt: 3_000,
              endedAt: delivery === "subsecond" || delivery === "below thresholds" ? 3_999 : 15_500,
              output: { skill: skillId, ok: delivery !== "negative output",
                travelledDistance: delivery === "short distance" || delivery === "below thresholds" ? 0.49 : 25.6 } } }, material.version);
        };
        const handle = await createSessionRuntime({
          ...input,
          ...liveAdapter,
          ...(executionIdOverride !== undefined ? {
            generateId: (prefix: string) => prefix === "exec" ? executionIdOverride : `${prefix}_${randomUUID()}`,
          } : {}),
          shortActionWaitMs: delivery === "short wait" || delivery === "live trial" ? 3_000 : 0,
          stores: {
            ...input.stores,
            ...(executionIdOverride !== undefined ? { journal: createInMemoryExecutionJournal() } : {}),
            l4: delivery === "live trial" ? input.stores.l4 : {
              ...input.stores.l4,
              subscribe(listener) {
                events.on("lifecycle", listener);
                return () => events.off("lifecycle", listener);
              },
              async start({ executionId, materialRef }) {
                if (root === "unavailable registry") {
                  t.mock.method(registry, "getExact", async () => { throw new Error("registry unavailable"); }, { times: 1 });
                }
                if (delivery === "start error") throw new Error(summary);
                if (delivery === "rejected start") return { kind: "rejected", executionId, code: "busy", reason: summary };
                if (delivery === "already hinted") {
                  const alreadyHinted = [evidence, ...Object.values(hintsFor(executionId))].join(" ");
                  return { kind: "accepted", executionId, status, summary: alreadyHinted };
                }
                if (delivery === "notice" || delivery === "rich notice" || delivery === "short wait") {
                  materialRefForStatus = materialRef;
                  return { kind: "accepted", executionId, status: "running", summary: "Trial started." };
                }
                if (measured || root === "base") await measure(materialRef, executionId);
                if (delivery === "start and notice") {
                  const alreadyHinted = `Observed step. ${hintsFor(executionId).call}`;
                  events.emit("lifecycle", {
                    executionId, eventId: "step-done", revision: 1, occurredAt: 1_000,
                    type: "completed", status: "completed", summary: "Observed step.", resultRefs: ["test:report"],
                  });
                  return { kind: "accepted", executionId, status, summary: alreadyHinted };
                }
                return { kind: "accepted", executionId, status, summary };
              },
              async getStatus(executionId) {
                if (delivery !== "short wait") return input.stores.l4.getStatus(executionId);
                if (firstStatusRead) {
                  firstStatusRead = false;
                  return { executionId, status: "running", summary: "Trial in progress.", updatedAt: 1_000, completeness: "partial", resultRefs: [] };
                }
                if (measured && materialRefForStatus !== undefined) {
                  await measure(materialRefForStatus, executionId);
                  materialRefForStatus = undefined;
                }
                return { executionId, status, summary, updatedAt: 1_000, completeness: "complete", resultRefs: ["test:report"] };
              },
            },
          },
          model: modelProvider(call),
        });
        try {
          await handle.runtime.run({ trigger: { type: "user_input", content: "Execute this Skill." } });
          const readTranscript = () => input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
          const reply = (await readTranscript()).find(({ message }) => message.metadata?.toolName === call.name)?.message;
          let content = reply?.content ?? "";
          const toolStatus = delivery === "notice" || delivery === "rich notice" ? "running" : status === "unknown" ? "failed" : status;
          assert.equal(reply?.metadata?.toolResultStatus, toolStatus, content);
          const executionId = reply?.metadata?.externalExecutionId;
          assert.ok(typeof executionId === "string", content);
          if (delivery === "notice" || delivery === "rich notice") {
            assert.doesNotMatch(content, /promote_after_trial/);
            assert.doesNotMatch(content, /elapsed=|travelled=/);
            if (measured) await measure(materialRefForStatus!, executionId);
            if (root === "published during trial") await publish();
            if (root === "superseded during trial") {
              await registry.reviseCandidate({
                namespace: ref.namespace, skillId, candidateRevision: 1, definition: { ...definition, version: "1.1.0" },
                mutationId: "revise", expectedRevision: 1, changeSummary: "Revise the running candidate.",
              }, context);
            }
            handle.observer.subscribe((event) => {
              if (event.kind === "wakeup_run_finished") events.emit("wakeup");
            });
            const finished = once(events, "wakeup", { signal: AbortSignal.timeout(5_000) });
            const terminal = {
              executionId, eventId: "trial-ended", revision: 2, occurredAt: 1_001,
              type: status, status, summary, resultRefs: ["test:report"],
            };
            events.emit("lifecycle", terminal);
            // The first confirmed terminal snapshot wins even if L4 replays the same event.
            events.emit("lifecycle", terminal);
            await finished;
            content = (await readTranscript()).find(({ message }) =>
              message.content?.includes(`type: execution_${status}`)
            )?.message.content ?? "";
          }
          if (delivery === "live trial") {
            const report = await input.stores.l4.readResult({ executionId, sessionId: handle.sessionId });
            assert.equal(report.status, "completed");
            assert.match(report.content, /"summary":\s*"moved east"/);
          } else if (delivery === "rich summary" || delivery === "rich notice") {
            const summaryBody = content.split(" | payload=")[0] ?? content;
            assert.ok(summaryBody.includes("MAP_TAIL_MARKER"), `expected rich summary intact (>500 chars), got: ${summaryBody}`);
            assert.ok(!summaryBody.includes("…"), `unexpected 500-char truncation ellipsis in: ${summaryBody}`);
          } else {
            assert.ok(content.includes(status === "unknown" ? "state is unknown" : evidence), content);
          }
          if (measured || alreadyMeasured) {
            assert.ok(content.includes(alreadyMeasured ? "[elapsed=8s, travelledDistance=14m]" : "[elapsed=13s, travelled=26m]"), content);
            assert.equal(content.match(/\belapsed\s*=/gi)?.length, 1, content);
            assert.equal(content.match(/\btravelled(?:Distance)?\s*=/gi)?.length, 1, content);
          }
          if (delivery === "long travelled" || delivery === "long measured") {
            const detail = content.slice(content.indexOf(evidence)).split(" Read full report")[0];
            assert.ok(detail.length <= 1_600, detail);
            assert.match(detail, /\btravelled=12m\b/);
            assert.match(detail, delivery === "long travelled" ? /\belapsed=13s\b/ : /\belapsed=5s\b/);
          }
          if (delivery === "subsecond") {
            assert.match(content, /\[travelled=26m\]/);
            assert.doesNotMatch(content, /elapsed=/);
          } else if (delivery === "short distance") {
            assert.match(content, /\[elapsed=13s\]/);
            assert.doesNotMatch(content, /travelled=/);
          } else if (delivery === "below thresholds") {
            assert.doesNotMatch(content, /elapsed=|travelled=/);
          } else if (delivery === "negative output") {
            assert.match(content, /returned ok=false/);
          }
          if (expectedHint === "none") {
            assert.doesNotMatch(content, /promote_after_trial/);
          } else {
            const hints = hintsFor(executionId);
            const hint = hints[expectedHint];
            if (expectedHint !== "exact") assert.ok(hints.exact.length > 1_600);
            if (expectedHint === "compact" || expectedHint === "reference") assert.ok(hints.call.length > 1_600);
            if (expectedHint === "reference") assert.ok(hints.compact.length > 1_600);
            assert.ok(hint.length <= 1_600);
            assert.ok(content.includes(hint), content);
            assert.equal(content.match(/promote_after_trial/g)?.length, 1, content);
            assert.match(content, /Read full report with skill__result/);
          }
          await handle.flushSkillMetrics?.();
          const exact = await registry.getExact(ref, context);
          const published = root === "release" || root === "published during trial";
          assert.equal(exact.releases.length, published ? 1 : 0);
          const recordedTrial = delivery === "live trial" || measured;
          assert.equal(exact.aggregateRevision, published ? 4 : recordedTrial || root === "superseded during trial" ? 2 : 1);
          if (recordedTrial) {
            const candidate = await registry.getCandidate(ref.namespace, ref.skillId, 1, context);
            assert.equal(candidate.status, "open");
            assert.equal(candidate.trialRecordIds.length, 1);
            const trial = await registry.getEvidenceRecord(candidate.trialRecordIds[0]!, context);
            assert.ok(trial !== null && "trialId" in trial);
            const outcome = status === "completed" ? "observed" : status === "cancelled" ? "inconclusive" : "failed";
            assert.equal(trial.outcome, outcome);
          }
        } finally {
          await handle.close();
          await liveAdapter?.host.shutdown();
        }
      });
    });
  }

  it("wires startup skill-name fallback and surfaces session.repetition-facts after queued/execution failures without double-counting", async () => {
    await withRuntime(async (input) => {
      await registerMoveStep(input.stores);
      const seenContexts: string[] = [];
      let l4Mode: "fail" | "unknown" | "rejected" | "throw" = "fail";
      const originalStart = input.stores.l4.start.bind(input.stores.l4);
      const l4Listeners = new Set<(event: unknown) => void>();
      const originalSubscribe = input.stores.l4.subscribe.bind(input.stores.l4);
      const wrappedL4: typeof input.stores.l4 = {
        ...input.stores.l4,
        subscribe(listener) {
          l4Listeners.add(listener as (event: unknown) => void);
          const unsub = originalSubscribe(listener);
          return () => {
            l4Listeners.delete(listener as (event: unknown) => void);
            unsub();
          };
        },
        async start(startInput) {
          if (l4Mode === "throw") {
            throw new Error("l4 start exploded");
          }
          if (l4Mode === "rejected") {
            return {
              kind: "rejected",
              executionId: startInput.executionId,
              code: "busy",
              reason: "adapter busy",
            };
          }
          if (l4Mode === "unknown") {
            return {
              kind: "accepted",
              executionId: startInput.executionId,
              status: "unknown",
              summary: "effect_unconfirmed: readback lost",
              revision: 1,
            };
          }
          if (l4Mode === "fail") {
            // Emit both a synchronous terminal lifecycle event and a terminal
            // start reply to verify atomic consumption prevents double-counting.
            const evt = {
              eventId: `evt_${startInput.executionId}`,
              executionId: startInput.executionId,
              revision: 1,
              occurredAt: Date.now(),
              type: "failed",
              status: "failed",
              summary: "blocked: cannot step into wall",
              resultRefs: [],
            };
            for (const listener of l4Listeners) {
              listener(evt);
            }
            return {
              kind: "accepted",
              executionId: startInput.executionId,
              status: "failed",
              summary: "blocked: cannot step into wall",
              revision: 1,
            };
          }
          return originalStart(startInput);
        },
      };

      const handle = await createSessionRuntime({
        ...input,
        stores: { ...input.stores, l4: wrappedL4 },
        model: {
          id: "fake",
          async generate(request) {
            seenContexts.push(JSON.stringify(request.messages));
            return {
              finishReason: "stop",
              content: "observed",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        // Installed skill resolves immediately after startup without capability__list,
        // while opaque handles remain strictly session-local.
        const resolved = handle.resolveSkillHandle?.("grid.move_step");
        assert.equal(resolved?.skillId, "grid.move_step");
        assert.equal(handle.resolveSkillHandle?.("sk_dead_1"), undefined);
        assert.equal(handle.resolveSkillHandle?.("doc_dead_1"), undefined);
        assert.equal(handle.resolveSkillHandle?.("cur_dead_1"), undefined);
        assert.ok(resolved !== undefined);
        assert.ok(handle.dispatchQueuedSkill !== undefined);
        assert.ok(handle.standingOrderExecutor);
        const invalidOrder = await handle.standingOrderExecutor({
          orderId: "invalid-input", triggerIndex: 1, skill: resolved, inputs: {},
        });
        assert.equal(invalidOrder.ok, false);
        assert.match(invalidOrder.reason ?? "", /inputs\.target.*required/i);

        // Rejected and thrown l4.start calls must clean up and never trigger repetition signal.
        l4Mode = "rejected";
        const rejected = await handle.dispatchQueuedSkill({
          id: "q-rej",
          skill: resolved,
          inputs: { target: "east" },
        });
        assert.equal(rejected.ok, false);

        l4Mode = "throw";
        await assert.rejects(
          () =>
            handle.dispatchQueuedSkill!({
              id: "q-throw",
              skill: resolved,
              inputs: { target: "east" },
            }),
          /l4 start exploded/
        );

        // 5 terminal samples (< REPETITION_MIN_SAMPLES=6) must NOT trigger even when
        // both l4.subscribe and l4.start report terminal status (proves no double-counting).
        l4Mode = "fail";
        for (let i = 0; i < 4; i += 1) {
          await handle.dispatchQueuedSkill({
            id: `q-fail-${i}`,
            skill: resolved,
            inputs: { target: "east" },
          });
        }
        l4Mode = "unknown";
        await handle.dispatchQueuedSkill({
          id: "q-unk-1",
          skill: resolved,
          inputs: { target: "east" },
        });
        await handle.runtime.run({
          trigger: { type: "user_input", content: "check before threshold" },
        });
        assert.equal(
          seenContexts[0]?.includes("session.repetition-facts"),
          false,
          "5 terminal executions must stay below min sample threshold (no double-counting)"
        );

        // 6th terminal sample crosses threshold -> surfaces factual repetition signal.
        l4Mode = "fail";
        await handle.dispatchQueuedSkill({
          id: "q-fail-5",
          skill: resolved,
          inputs: { target: "east" },
        });
        await handle.runtime.run({
          trigger: { type: "user_input", content: "check after threshold" },
        });
        assert.match(
          seenContexts[1] ?? "",
          /session\.repetition-facts[\s\S]*Repetition facts \(last 6 skill executions\): 6\/6 failed[\s\S]*grid\.move_step:blocked x5/
        );
      } finally {
        await handle.close();
      }
    });
  });

  it("reports bounded stops to affect and surfaces repeated chunk targets", async () => {
    await withRuntime(async (input) => {
      const skill = await registerMoveStep(input.stores);
      const outcomes: [status: string, repetitionDetected: boolean][] = [];
      const contexts: string[] = [];
      let summary = "";
      const handle = await createSessionRuntime({
        ...input,
        stores: {
          ...input.stores,
          l4: {
            ...input.stores.l4,
            async start({ executionId }) {
              return { kind: "accepted", executionId, status: "failed", summary };
            },
          },
        },
        onExecutionOutcome: ({ status, repetitionDetected }) => outcomes.push([status, repetitionDetected]),
        model: {
          id: "fake",
          async generate(request) {
            contexts.push(JSON.stringify(request.messages));
            return {
              finishReason: "stop",
              content: "observed",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        const dispatch = handle.dispatchQueuedSkill;
        assert.ok(dispatch);
        const chunks = [
          "edit_budget_exhausted: chunk ended",
          "chunk ended; stop=maxSegments",
          "maxActions: chunk ended",
          "Skill execution chunk failed: budget_exhausted: caller limit reached.",
          "Skill execution chunk failed: operation_failed: chunk ended; stop=maxWallTimeMs.",
          "time_limit: chunk ended",
          "Skill execution chunk failed: maxFrontierProbes: survey stopped (maxFrontierProbes).",
          "maxSearchRuns: chunk ended",
          "maxSearchNodes: chunk ended",
          "maxSearchEdges: chunk ended",
          "maxSections: chunk ended",
          "maxVerifications: chunk ended",
        ];
        const distinctTargets = [
          ["Skill execution chunk failed: invalid_input: maxActions must be positive.", "failed"],
          ["Skill execution chunk failed: blocked: previous step had stop=time_limit.", "failed"],
          ["maxSegmentsExceeded: unrecognized reason", "failed"],
          ...chunks.map((terminalSummary) => [terminalSummary, "budget_stopped"]),
        ];
        for (const [i, [terminalSummary, expectedStatus]] of distinctTargets.entries()) {
          summary = terminalSummary;
          const result = await dispatch({ id: `chunk-${i}`, skill, inputs: { target: `sector-${i}` } });
          assert.equal(result.status, "failed", summary);
          assert.deepEqual(outcomes.splice(0), [[expectedStatus, false]], summary);
        }
        await handle.runtime.run({ trigger: { type: "user_input", content: "inspect chunks" } });
        assert.doesNotMatch(contexts[0], /session\.repetition-facts/);

        summary = "time_limit: chunk ended";
        for (const [i, repeated] of [false, false, true].entries()) {
          await dispatch({ id: `revisit-${i}`, skill, inputs: { target: "revisited" } });
          assert.deepEqual(outcomes.splice(0), [["budget_stopped", repeated]], `visit ${i + 1}`);
        }
        await handle.runtime.run({ trigger: { type: "user_input", content: "inspect revisits" } });
        assert.match(
          contexts[1],
          /session\.repetition-facts[\s\S]*0\/12 failed; repeated targets: grid\.move_step@revisited x3/
        );
      } finally {
        await handle.close();
      }
    });
  });

  it("classifies movement executions with >=16m observed displacement as partial_progress instead of hard failures", async () => {
    await withRuntime(async (input) => {
      const moveSkill = await registerMoveStep(input.stores);
      const base = GRIDWORLD_BASE_SKILLS[0];
      const baseDef = gridworldBaseDefinitionFor(base.skillId);
      const { ref: nonMoveSkill } = await input.stores.registry.registerBase(
        {
          definition: { ...baseDef, skillId: "item.craft" },
          providerRegistrationRevision: "r1",
          contract: baseDef.execution.contract,
          implementation: {
            bindingKey: base.bindingKey,
            implementationId: base.implementationId,
            implementationVersion: base.implementationVersion,
          },
          mutationId: "m-item-craft-partial-test",
          expectedRevision: 0,
        },
        {
          actorId: "installer",
          source: "test",
          providerId: "gridworld-package",
          permissions: ["registry.read", "registry.base.register"],
          readableNamespaces: ["gridworld"],
        }
      );
      const outcomes: Array<{ skillId: string; status: string; repetitionDetected: boolean; displacementM?: number }> = [];
      let now = 10_000;
      let space = "overworld";
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      let moveEndPos: { x: number; y: number; z: number; spaceId: string } | undefined;

      const host: GameAdapterHost = Object.create(input.host);
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        dimension: space,
        stateSnapshot: { selfSubject: { kind: "entity", id: "agent" }, fields: { position: "gridworld:position" } },
      });
      host.subscribeObservations = (listener) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      };
      const feed = new EventEmitter();
      let ingestPosition: ((x: number, y: number, z: number, nextSpace: string) => Promise<void>) | undefined;

      const handle = await createSessionRuntime({
        ...input,
        host,
        leaseManager: createLeaseManager(host),
        clock: () => now,
        stores: {
          ...input.stores,
          l4: {
            ...input.stores.l4,
            async start({ executionId }) {
              if (moveEndPos && ingestPosition) {
                now += 5_000;
                await ingestPosition(moveEndPos.x, moveEndPos.y, moveEndPos.z, moveEndPos.spaceId);
              }
              return { kind: "accepted", executionId, status: "failed", summary: "open_water_ahead: stopped at coast" };
            },
          },
        },
        onExecutionOutcome: (outcome) => outcomes.push(outcome),
        model: {
          id: "fake",
          async generate(request) {
            return {
              finishReason: "stop",
              content: "observed",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      const unsubscribe = handle.observer.subscribe((event) => {
        if (["observation_ingested", "observation_ingest_failed", "observation_rejected"].includes(event.kind)) {
          feed.emit("ingested", event);
        }
      });
      ingestPosition = async (x, y, z, nextSpace) => {
        space = nextSpace;
        const address = { worldId: WORLD.worldId, generation: WORLD.generation };
        const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
        const ingested = once(feed, "ingested", { signal: AbortSignal.timeout(5_000) });
        assert.ok(receive);
        receive({
          world,
          observations: [
            {
              observationId: `dim-${now}`,
              kind: "assertion",
              world,
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now },
              evidenceRefs: [],
              subject: { ...address, kind: "entity", entityId: "agent" },
              property: { namespace: "gridworld", name: "dimension" },
              value: { type: "string", value: nextSpace },
            },
            {
              observationId: `pos-${now}`,
              kind: "assertion",
              world,
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now },
              evidenceRefs: [],
              subject: { ...address, kind: "entity", entityId: "agent" },
              property: { namespace: "gridworld", name: "position" },
              value: { type: "json", schemaId: "position-v1", value: { x, y, z } },
            },
          ],
        });
        const [event] = (await ingested) as [SessionObserverEvent];
        assert.equal(event.kind, "observation_ingested", JSON.stringify(event.payload));
      };
      try {
        const dispatch = handle.dispatchQueuedSkill;
        assert.ok(dispatch);
        const cases: ReadonlyArray<{
          readonly label: string;
          readonly skill: typeof moveSkill;
          readonly start: readonly [number, number, number, string];
          readonly end: readonly [number, number, number, string];
          readonly expectedStatus: string;
          readonly expectedDisplacement?: number;
        }> = [
          {
            label: "movement advancing 48m reports partial_progress",
            skill: moveSkill,
            start: [0, 64, 0, "overworld"],
            end: [48, 64, 0, "overworld"],
            expectedStatus: "partial_progress",
            expectedDisplacement: 48,
          },
          {
            label: "movement stuck at 6m stays hard failed",
            skill: moveSkill,
            start: [48, 64, 0, "overworld"],
            end: [54, 64, 0, "overworld"],
            expectedStatus: "failed",
            expectedDisplacement: 6,
          },
          {
            label: "non-movement skill stays failed even after 40m drift",
            skill: nonMoveSkill,
            start: [54, 64, 0, "overworld"],
            end: [94, 64, 0, "overworld"],
            expectedStatus: "failed",
            expectedDisplacement: 40,
          },
          {
            label: "cross-space movement jump ignores coordinates and stays failed",
            skill: moveSkill,
            start: [94, 64, 0, "overworld"],
            end: [200, 64, 0, "the_nether"],
            expectedStatus: "failed",
            expectedDisplacement: undefined,
          },
        ];

        for (const [idx, tc] of cases.entries()) {
          now += 1_000;
          await ingestPosition(tc.start[0], tc.start[1], tc.start[2], tc.start[3]);
          moveEndPos = { x: tc.end[0], y: tc.end[1], z: tc.end[2], spaceId: tc.end[3] };
          await dispatch({ id: `partial-${idx}`, skill: tc.skill, inputs: { target: `t-${idx}` } });
          const outcome = outcomes.pop();
          assert.equal(outcome?.status, tc.expectedStatus, tc.label);
          assert.equal(outcome?.displacementM, tc.expectedDisplacement, tc.label);
        }
      } finally {
        unsubscribe();
        await handle.close();
      }
    });
  });

  it("createExecutionRepetitionTracker stays silent on healthy progress and emits factual signal on failure bursts or target oscillation", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly samples: ReadonlyArray<{
        readonly skillId: string;
        readonly targetKey?: string;
        readonly status: string;
        readonly reason?: string;
        readonly at: number;
      }>;
      readonly expectSignal: boolean;
      readonly expectPattern?: RegExp;
    }> = [
      {
        label: "healthy progression across distinct coordinates stays silent",
        samples: Array.from({ length: 12 }, (_, i) => ({
          skillId: i % 2 === 0 ? "block.mine" : "move.step",
          targetKey: `(${i},50,0)`,
          status: "completed",
          at: 1_000 + i * 1_000,
        })),
        expectSignal: false,
      },
      {
        label: "healthy 2-skill progression with 2 incidental failures stays silent",
        samples: Array.from({ length: 12 }, (_, i) => ({
          skillId: i % 2 === 0 ? "block.excavate" : "move.travel_to",
          targetKey: `(${i},64,0)`,
          status: i === 3 || i === 8 ? "failed" : "completed",
          reason: i === 3 ? "out_of_reach" : i === 8 ? "timeout" : undefined,
          at: 1_000 + i * 1_000,
        })),
        expectSignal: false,
      },
      {
        label: "bounded chunks with distinct or omitted targets stay silent across a full window",
        samples: Array.from({ length: 12 }, (_, i) => ({
          skillId: "survey",
          targetKey: i % 2 === 0 ? `sector-${i}` : undefined,
          status: "failed",
          reason: ["edit_budget_exhausted", "maxSegments", "time_limit"][i % 3],
          at: i + 1,
        })),
        expectSignal: false,
      },
      {
        label: "three budget stops at the same target report the target and zero failures",
        samples: Array.from({ length: 6 }, (_, i) => ({
          skillId: "survey",
          targetKey: i < 3 ? "sector-a" : undefined,
          status: "failed",
          reason: "maxSegments",
          at: i + 1,
        })),
        expectSignal: true,
        expectPattern: /0\/6 failed; repeated targets: survey@sector-a x3/,
      },
      {
        label: "hard failures, missing reasons and unknown outcomes count alongside bounded stops",
        samples: [
          { skillId: "survey", status: "failed", reason: "time_limit", at: 1 },
          { skillId: "survey", status: "failed", reason: "blocked", at: 2 },
          { skillId: "survey", status: "failed", reason: "no_path_geometry", at: 3 },
          { skillId: "survey", status: "failed", reason: "invalid_input", at: 4 },
          { skillId: "survey", status: "failed", at: 5 },
          { skillId: "survey", status: "unknown", reason: "time_limit", at: 6 },
        ],
        expectSignal: true,
        expectPattern: /5\/6 failed \(survey:blocked x1, survey:no_path_geometry x1, survey:invalid_input x1\)/,
      },
      {
        label: "low-diversity 2-skill loop with repeated target and 3 failures emits factual signal",
        samples: Array.from({ length: 12 }, (_, i) => ({
          skillId: i % 2 === 0 ? "block.excavate" : "move.travel_to",
          targetKey: i === 0 || i === 4 ? "(10,64,10)" : `(${i},64,0)`,
          status: i === 1 || i === 5 || i === 9 ? "failed" : "completed",
          reason: i === 1 ? "blocked" : i === 5 ? "timeout" : i === 9 ? "no_path" : undefined,
          at: 1_000 + i * 1_000,
        })),
        expectSignal: true,
        expectPattern: /Repetition facts \(last 12 skill executions\): 3\/12 failed/,
      },
      {
        label: "3 identical skill failures in window emit factual repetition signal",
        samples: [
          { skillId: "move.step", status: "completed", at: 1_000 },
          { skillId: "move.step", status: "failed", reason: "blocked", at: 2_000 },
          { skillId: "block.mine", targetKey: "(1,50,1)", status: "completed", at: 3_000 },
          { skillId: "move.step", status: "failed", reason: "blocked", at: 4_000 },
          { skillId: "column.stack", status: "completed", at: 5_000 },
          { skillId: "move.step", status: "failed", reason: "blocked", at: 6_000 },
        ],
        expectSignal: true,
        expectPattern: /move\.step:blocked x3/,
      },
      {
        label: "repeated identical target oscillation emits factual repetition signal",
        samples: [
          { skillId: "block.mine", targetKey: "(-1163,51,399)", status: "completed", at: 1_000 },
          { skillId: "column.stack", status: "completed", at: 2_000 },
          { skillId: "block.mine", targetKey: "(-1163,51,399)", status: "completed", at: 3_000 },
          { skillId: "move.step", status: "completed", at: 4_000 },
          { skillId: "column.stack", status: "completed", at: 5_000 },
          { skillId: "block.mine", targetKey: "(-1163,51,399)", status: "completed", at: 6_000 },
        ],
        expectSignal: true,
        expectPattern: /block\.mine@\(-1163,51,399\) x3/,
      },
    ];

    for (const tc of cases) {
      const tracker = createExecutionRepetitionTracker();
      for (const sample of tc.samples) {
        tracker.record(sample);
      }
      const sig = tracker.signal(10_000);
      if (!tc.expectSignal) {
        assert.equal(sig, undefined, tc.label);
      } else {
        assert.notEqual(sig, undefined, tc.label);
        assert.equal(sig?.id, "session.repetition-facts", tc.label);
        assert.equal(sig?.kind, "observation", tc.label);
        if (tc.expectPattern !== undefined) {
          assert.match(sig!.summary, tc.expectPattern, tc.label);
        }
      }
    }
  });

  it("createExecutionRepetitionTracker surfaces an optional blueprint note only for injected placement-geometry failure bursts", () => {
    const placementReasons = new Set([
      "support_face_not_visible",
      "body_in_target",
      "support_not_solid",
      "target_occupied",
    ]);
    const placementSamples = [
      { skillId: "placement.apply", targetKey: "(1,64,1)", status: "failed", reason: "body_in_target", at: 1 },
      { skillId: "placement.apply", targetKey: "(2,64,1)", status: "failed", reason: "support_face_not_visible", at: 2 },
      { skillId: "placement.apply", targetKey: "(3,64,1)", status: "failed", reason: "support_not_solid", at: 3 },
    ];
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly placementGeometryFailureReasons?: ReadonlySet<string>;
      readonly samples: ReadonlyArray<{
        readonly skillId: string;
        readonly targetKey?: string;
        readonly status: string;
        readonly reason?: string;
        readonly at: number;
      }>;
      readonly options?: {
        readonly blueprintToolsAvailable?: boolean;
        readonly hasActiveBlueprint?: boolean;
      };
      readonly expectSignal: boolean;
      readonly expectBlueprintNote: boolean;
    }> = [
      {
        label: "three injected placement geometry failures below the sample floor emit a signal with the optional blueprint note when design is available and no blueprint is active",
        placementGeometryFailureReasons: placementReasons,
        samples: placementSamples,
        options: { blueprintToolsAvailable: true, hasActiveBlueprint: false },
        expectSignal: true,
        expectBlueprintNote: true,
      },
      {
        label: "an active blueprint suppresses the optional blueprint note",
        placementGeometryFailureReasons: placementReasons,
        samples: placementSamples,
        options: { blueprintToolsAvailable: true, hasActiveBlueprint: true },
        expectSignal: true,
        expectBlueprintNote: false,
      },
      {
        label: "unknown active-blueprint state (undefined) suppresses the optional blueprint note",
        placementGeometryFailureReasons: placementReasons,
        samples: placementSamples,
        options: { blueprintToolsAvailable: true },
        expectSignal: true,
        expectBlueprintNote: false,
      },
      {
        label: "a missing design tool suppresses the optional blueprint note",
        placementGeometryFailureReasons: placementReasons,
        samples: placementSamples,
        options: { blueprintToolsAvailable: false, hasActiveBlueprint: false },
        expectSignal: true,
        expectBlueprintNote: false,
      },
      {
        label: "omitted signal options emit the factual signal without the blueprint note",
        placementGeometryFailureReasons: placementReasons,
        samples: placementSamples,
        expectSignal: true,
        expectBlueprintNote: false,
      },
      {
        label: "omitted adapter placement-geometry reasons keep the tracker silent below the sample floor",
        samples: placementSamples,
        options: { blueprintToolsAvailable: true, hasActiveBlueprint: false },
        expectSignal: false,
        expectBlueprintNote: false,
      },
      {
        label: "non-injected reasons such as target_occluded below the sample floor stay silent",
        placementGeometryFailureReasons: placementReasons,
        samples: [
          { skillId: "gather.one", targetKey: "(1,64,1)", status: "failed", reason: "target_occluded", at: 1 },
          { skillId: "gather.two", targetKey: "(2,64,1)", status: "failed", reason: "target_occluded", at: 2 },
          { skillId: "survey.region", targetKey: "(3,64,1)", status: "failed", reason: "target_occluded", at: 3 },
        ],
        options: { blueprintToolsAvailable: true, hasActiveBlueprint: false },
        expectSignal: false,
        expectBlueprintNote: false,
      },
    ];

    for (const tc of cases) {
      const tracker = createExecutionRepetitionTracker(
        12,
        tc.placementGeometryFailureReasons === undefined
          ? undefined
          : { placementGeometryFailureReasons: tc.placementGeometryFailureReasons }
      );
      for (const sample of tc.samples) {
        tracker.record(sample);
      }
      const sig = tracker.signal(10_000, tc.options);
      if (!tc.expectSignal) {
        assert.equal(sig, undefined, tc.label);
        continue;
      }
      assert.notEqual(sig, undefined, tc.label);
      assert.equal(sig?.id, "session.repetition-facts", tc.label);
      if (tc.expectBlueprintNote) {
        assert.match(sig!.summary, /Repeated placement geometry failures observed with no active spatial blueprint/, tc.label);
        assert.match(sig!.summary, /for any multi-cell layout \(structure, plot, enclosure, stair, or grading\), lightweight blueprint__design \(runs in background, reconciles existing cells in siteBounds\) \+ blueprint__plan\(operation:"next_batch"\) computes reachable steps, visible \{support, face\}, and vantages/, tc.label);
      } else {
        assert.doesNotMatch(sig!.summary, /blueprint__design/, tc.label);
      }
    }
  });

  it("hasActiveSpatialBlueprintWork treats legacy undefined, planned, in_progress, paused blueprints and running design jobs as active", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly blueprints: ReadonlyArray<{ readonly status?: string }>;
      readonly designJobs: ReadonlyArray<{ readonly status: string }>;
      readonly expected: boolean;
    }> = [
      { label: "empty blueprints and jobs", blueprints: [], designJobs: [], expected: false },
      { label: "completed blueprint only", blueprints: [{ status: "completed" }], designJobs: [], expected: false },
      { label: "abandoned blueprint only", blueprints: [{ status: "abandoned" }], designJobs: [], expected: false },
      { label: "terminal design jobs only", blueprints: [], designJobs: [{ status: "completed" }, { status: "failed" }, { status: "disconnected" }], expected: false },
      { label: "planned blueprint", blueprints: [{ status: "planned" }], designJobs: [], expected: true },
      { label: "in_progress blueprint", blueprints: [{ status: "in_progress" }], designJobs: [], expected: true },
      { label: "paused blueprint", blueprints: [{ status: "paused" }], designJobs: [], expected: true },
      { label: "legacy blueprint with undefined status defaults to planned", blueprints: [{}], designJobs: [], expected: true },
      { label: "running design job with no active blueprints", blueprints: [{ status: "completed" }], designJobs: [{ status: "running" }], expected: true },
    ];

    for (const tc of cases) {
      assert.equal(
        hasActiveSpatialBlueprintWork(tc.blueprints, tc.designJobs),
        tc.expected,
        tc.label
      );
    }
  });

  it("updates live readable skill-name resolution immediately when skill__manage derives a candidate", async () => {
    await withRuntime(async (input) => {
      const moveSkill = GRIDWORLD_BASE_SKILLS.find(
        (entry) => entry.skillId === "grid.move_step"
      );
      assert.ok(moveSkill !== undefined);
      const definition = gridworldBaseDefinitionFor(moveSkill.skillId);
      await input.stores.registry.registerBase(
        {
          definition,
          providerRegistrationRevision: "r1",
          contract: definition.execution.contract,
          implementation: {
            bindingKey: moveSkill.bindingKey,
            implementationId: moveSkill.implementationId,
            implementationVersion: moveSkill.implementationVersion,
          },
          mutationId: "m-grid-move-step-live",
          expectedRevision: 0,
        },
        {
          actorId: "installer",
          source: "test",
          providerId: "gridworld-package",
          permissions: ["registry.read", "registry.base.register"],
          readableNamespaces: ["gridworld"],
        }
      );
      let turn = 0;
      let toolReply = "";
      const handle = await createSessionRuntime({
        ...input,
        model: {
          id: "fake",
          async generate(request) {
            turn += 1;
            if (turn === 1) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "tc_derive_live",
                    name: "skill__manage",
                    arguments: {
                      op: "derive",
                      payload: {
                        mutationId: "m-live-derive-1",
                        expectedRevision: 0,
                        changeSummary: "Step east once",
                        definition: {
                          kind: "derived",
                          namespace: "gridworld",
                          skillId: "grid.step_east_twice",
                          version: "1.0.0",
                          gameVersionRequirement: {
                            type: "exact",
                            scheme: "gridworld.semver",
                            value: "1.0.0",
                          },
                          description: "Move east.",
                          execution: {
                            type: "derived",
                            artifact: {
                              id: "grid.step_east_twice",
                              version: "1.0.0",
                              content: {
                                format: "ludens.skill-js",
                                schemaVersion: 1,
                                inputSchema: { type: "object", fields: {} },
                                outputSchema: {
                                  type: "object",
                                  fields: { skill: { type: "string" } },
                                },
                                dependencies: { move: "grid.move_step" },
                                code: "await api.call('move', { target: 'east' }); return { skill: 'grid.step_east_twice' };",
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
            const toolMsg = request.messages.find((m) => m.role === "tool");
            toolReply = typeof toolMsg?.content === "string" ? toolMsg.content : JSON.stringify(toolMsg);
            return {
              finishReason: "stop",
              content: "derived",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        assert.equal(handle.resolveSkillHandle?.("grid.step_east_twice"), undefined);
        await handle.runtime.run({
          trigger: { type: "user_input", content: "derive a skill" },
        });
        const liveResolved = handle.resolveSkillHandle?.("grid.step_east_twice");
        assert.equal(liveResolved?.skillId, "grid.step_east_twice", `toolReply=${toolReply}`);
        assert.equal(liveResolved?.namespace, "gridworld");
        assert.equal(
          handle.resolveSkillHandle?.("gridworld/grid.step_east_twice@1.0.0")?.skillId,
          "grid.step_east_twice"
        );
      } finally {
        await handle.close();
      }
      // Re-opening a fresh runtime must still resolve open unpublished candidates
      // for trial execution by both bare and versioned names.
      const restarted = await createSessionRuntime({
        ...input,
        session: { sessionId: handle.sessionId },
        model: {
          id: "fake",
          async generate(request) {
            return {
              finishReason: "stop",
              content: "ok",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        for (const id of [
          "grid.step_east_twice",
          "grid.step_east_twice@1.0.0",
          "gridworld/grid.step_east_twice@1.0.0",
        ]) {
          assert.equal(
            restarted.resolveSkillHandle?.(id)?.skillId,
            "grid.step_east_twice",
            `restarted startup resolver must keep candidate ${id}`
          );
        }
        // Active base skill remains resolvable and unshadowed.
        assert.equal(
          restarted.resolveSkillHandle?.("grid.move_step")?.skillId,
          "grid.move_step"
        );
      } finally {
        await restarted.close();
      }
      // Register a second open candidate for the same unpublished skillId
      // (v1.1.0) AND an open candidate for the already-active base skill
      // (grid.move_step v1.1.0), then restart to verify:
      // 1) Multiple open candidates fail closed on bare names while resolving by @version.
      // 2) An open candidate never shadows an active base/release skill at startup.
      const baseRef = {
        namespace: "gridworld",
        skillId: "grid.move_step",
        version: definition.version,
        contentHash: (
          await input.stores.registry.listAuthorized(
            { namespaces: ["gridworld"] },
            {
              actorId: "test",
              source: "test",
              permissions: ["registry.read"],
              readableNamespaces: ["gridworld"],
            }
          )
        ).find((s) => s.skillId === "grid.move_step")!.contentHash,
      };
      const candidateCtx = {
        actorId: "test",
        source: "test",
        permissions: ["registry.read", "registry.candidate.write"] as const,
        readableNamespaces: ["gridworld"],
      };
      const derivedDef = (skillId: string, version: string) => ({
        kind: "derived" as const,
        namespace: "gridworld",
        skillId,
        version,
        gameVersionRequirement: {
          type: "exact" as const,
          scheme: "gridworld.semver",
          value: "1.0.0",
        },
        description: `Derived ${skillId}@${version}.`,
        inputContract: { id: "ludens.derived.any", version: "1" },
        outputContract: { id: "ludens.derived.any", version: "1" },
        execution: {
          type: "derived" as const,
          artifact: {
            id: skillId,
            version,
            content: JSON.stringify({
              format: "ludens.skill-ir",
              schemaVersion: 1,
              root: {
                type: "sequence",
                steps: [
                  {
                    type: "call",
                    callId: "s1",
                    target: baseRef,
                    inputs: { target: { type: "literal", value: "east" } },
                  },
                ],
              },
              outputs: {
                skill: { type: "literal", value: skillId },
              },
            }),
          },
        },
        dependencyRefs: [baseRef],
        lineage: {
          relation: "derived-from" as const,
          sources: [baseRef],
        },
      });
      await input.stores.registry.reviseCandidate(
        {
          namespace: "gridworld",
          skillId: "grid.step_east_twice",
          candidateRevision: 1,
          definition: derivedDef("grid.step_east_twice", "1.1.0"),
          changeSummary: "Revised open candidate v1.1.0",
          mutationId: "m-cand-v110",
          expectedRevision: 1,
        },
        candidateCtx
      );
      await input.stores.registry.createCandidate(
        {
          definition: derivedDef("grid.move_step", "1.1.0"),
          changeSummary: "Candidate alongside active base skill",
          mutationId: "m-cand-shadow",
          expectedRevision: 1,
        },
        candidateCtx
      );
      let rejectAdapterTarget = false;
      const wrappedLeaseManager = {
        ...input.leaseManager,
        acquire(req: Parameters<typeof input.leaseManager.acquire>[0]) {
          const lease = input.leaseManager.acquire(req);
          return {
            ...lease,
            skillAdapterPort: {
              ...lease.skillAdapterPort,
              async validateInputs(
                checkReq: Parameters<
                  NonNullable<typeof lease.skillAdapterPort.validateInputs>
                >[0]
              ) {
                if (rejectAdapterTarget) {
                  return {
                    valid: false,
                    issues: [
                      {
                        path: "inputs.target",
                        message: "adapter blocked target",
                      },
                    ],
                  };
                }
                return lease.skillAdapterPort.validateInputs !== undefined
                  ? lease.skillAdapterPort.validateInputs(checkReq)
                  : { valid: true, issues: [] };
              },
            },
          };
        },
      };
      const restartedMulti = await createSessionRuntime({
        ...input,
        leaseManager: wrappedLeaseManager,
        session: { sessionId: handle.sessionId },
        model: {
          id: "fake",
          async generate(request) {
            return {
              finishReason: "stop",
              content: "ok",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        // Revised open candidate head (v1.1.0) replaces superseded v1.0.0 cleanly at startup.
        assert.equal(
          restartedMulti.resolveSkillHandle?.("grid.step_east_twice")?.version,
          "1.1.0"
        );
        assert.equal(
          restartedMulti.resolveSkillHandle?.("gridworld/grid.step_east_twice@1.1.0")?.version,
          "1.1.0"
        );
        assert.equal(
          restartedMulti.resolveSkillHandle?.("gridworld/grid.step_east_twice@1.0.0"),
          undefined,
          "superseded candidate v1.0.0 must not resolve after restart"
        );
        // Non-shadowing: active base skill remains unambiguously resolvable despite open candidate.
        assert.equal(
          restartedMulti.resolveSkillHandle?.("grid.move_step")?.version,
          definition.version
        );
        assert.equal(
          restartedMulti.resolveSkillHandle?.("gridworld/grid.move_step@1.1.0"),
          undefined,
          "open candidate for active skill must not shadow active base at startup"
        );
        const activeMoveRef = restartedMulti.resolveSkillHandle?.("grid.move_step");
        assert.ok(activeMoveRef !== undefined);
        const badQueued = await restartedMulti.validateQueuedSkill?.(activeMoveRef, {
          bogusField: 1,
        });
        assert.equal(badQueued?.ok, false);
        if (badQueued !== undefined && !badQueued.ok) {
          assert.match(
            badQueued.message,
            /; expected inputContract: grid\.move_step\(target: string\)$/
          );
        }
        rejectAdapterTarget = true;
        const adapterChecked = await restartedMulti.validateQueuedSkill?.(
          activeMoveRef,
          { target: "east" }
        );
        assert.equal(adapterChecked?.ok, false);
        if (adapterChecked !== undefined && !adapterChecked.ok) {
          assert.equal(
            adapterChecked.message,
            "adapter rejected inputs at inputs.target: adapter blocked target; expected inputContract: grid.move_step(target: string)"
          );
        }
      } finally {
        await restartedMulti.close();
      }
    });
  });

  it("revising a derived candidate updates live readable resolution without self-poisoning as ambiguous", async () => {
    await withRuntime(async (input) => {
      const moveSkill = GRIDWORLD_BASE_SKILLS.find(
        (entry) => entry.skillId === "grid.move_step"
      );
      assert.ok(moveSkill !== undefined);
      const definition = gridworldBaseDefinitionFor(moveSkill.skillId);
      await input.stores.registry.registerBase(
        {
          definition,
          providerRegistrationRevision: "r1",
          contract: definition.execution.contract,
          implementation: {
            bindingKey: moveSkill.bindingKey,
            implementationId: moveSkill.implementationId,
            implementationVersion: moveSkill.implementationVersion,
          },
          mutationId: "m-grid-move-step-revise-live",
          expectedRevision: 0,
        },
        {
          actorId: "installer",
          source: "test",
          providerId: "gridworld-package",
          permissions: ["registry.read", "registry.base.register"],
          readableNamespaces: ["gridworld"],
        }
      );
      const derivedPayload = (version: string, stepTarget: string) => ({
        changeSummary: `Version ${version}`,
        definition: {
          kind: "derived",
          namespace: "gridworld",
          skillId: "grid.step_revised",
          version,
          gameVersionRequirement: {
            type: "exact",
            scheme: "gridworld.semver",
            value: "1.0.0",
          },
          description: `Step ${stepTarget}.`,
          execution: {
            type: "derived",
            artifact: {
              id: "grid.step_revised",
              version,
              content: {
                format: "ludens.skill-js",
                schemaVersion: 1,
                inputSchema: { type: "object", fields: {} },
                outputSchema: {
                  type: "object",
                  fields: { skill: { type: "string" } },
                },
                dependencies: { move: "grid.move_step" },
                code: `await api.call('move', { target: ${JSON.stringify(stepTarget)} }); return { skill: 'grid.step_revised' };`,
              },
            },
          },
        },
      });
      let upgradeRef: SkillRef | undefined;
      const dispatchedPrompts = new Set<string>();
      const seenToolCallIds = new Set<string>();
      const toolRepliesByCallId = new Map<string, string>();
      const handle = await createSessionRuntime({
        ...input,
        model: {
          id: "fake",
          async generate(request) {
            for (const msg of request.messages) {
              if (
                msg.role === "tool" &&
                typeof msg.toolCallId === "string" &&
                !seenToolCallIds.has(msg.toolCallId)
              ) {
                seenToolCallIds.add(msg.toolCallId);
                toolRepliesByCallId.set(msg.toolCallId, String(msg.content ?? ""));
              }
            }
            const lastUserPrompt = [...request.messages]
              .reverse()
              .map((m) => (m.role === "user" ? String(m.content ?? "") : ""))
              .find((text) => text.length > 0 && !text.startsWith("<runtime_context>"));
            if (lastUserPrompt !== undefined && !dispatchedPrompts.has(lastUserPrompt)) {
              dispatchedPrompts.add(lastUserPrompt);
              const callForPrompt: Record<
                string,
                { id: string; arguments: Record<string, unknown> }
              > = {
                "derive v1.0.0": {
                  id: "tc_d1",
                  arguments: { op: "derive", payload: derivedPayload("1.0.0", "east") },
                },
                "revise v1.0.1": {
                  id: "tc_r1",
                  arguments: { op: "revise", payload: derivedPayload("1.0.1", "north") },
                },
                "revise v1.0.2": {
                  id: "tc_r2",
                  arguments: { op: "revise", payload: derivedPayload("1.0.2", "south") },
                },
                "validate v1.0.2": {
                  id: "tc_val",
                  arguments: { op: "validate", payload: { ref: "grid.step_revised" } },
                },
                "publish v1.0.2": {
                  id: "tc_pub",
                  arguments: { op: "publish", payload: { ref: "grid.step_revised" } },
                },
                "draft v1.1.0 after publish": {
                  id: "tc_draft_post_pub",
                  arguments: { op: "revise", payload: derivedPayload("1.1.0", "west") },
                },
                "validate upgrade": {
                  id: "tc_validate_upgrade",
                  arguments: { op: "validate", payload: { ref: upgradeRef } },
                },
                "publish upgrade": {
                  id: "tc_publish_upgrade",
                  arguments: { op: "publish", payload: { ref: upgradeRef } },
                },
              };
              const spec = callForPrompt[lastUserPrompt];
              if (spec !== undefined) {
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: spec.id,
                      name: "skill__manage",
                      arguments: spec.arguments,
                    },
                  ],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
            }
            return {
              finishReason: "stop",
              content: "done",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        await handle.runtime.run({
          trigger: { type: "user_input", content: "derive v1.0.0" },
        });
        assert.equal(handle.resolveSkillHandle?.("grid.step_revised")?.version, "1.0.0");

        await handle.runtime.run({
          trigger: { type: "user_input", content: "revise v1.0.1" },
        });
        assert.equal(handle.resolveSkillHandle?.("grid.step_revised")?.version, "1.0.1");

        await handle.runtime.run({
          trigger: { type: "user_input", content: "revise v1.0.2" },
        });
        // Bare and qualified readable names must resolve unambiguously to the
        // latest open candidate head (1.0.2), never AMBIGUOUS_SKILL_KEY.
        assert.equal(
          handle.resolveSkillHandle?.("grid.step_revised")?.version,
          "1.0.2"
        );
        assert.equal(
          handle.resolveSkillHandle?.("gridworld/grid.step_revised")?.version,
          "1.0.2"
        );
        assert.equal(
          handle.resolveSkillHandle?.("grid.step_revised@1.0.2")?.version,
          "1.0.2"
        );
        assert.equal(
          handle.resolveSkillHandle?.("grid.step_revised@1.0.0"),
          undefined,
          "superseded candidate revision must be evicted from live resolver"
        );
        assert.equal(
          handle.resolveSkillHandle?.("grid.step_revised@1.0.1"),
          undefined,
          "superseded candidate revision must be evicted from live resolver"
        );

        // Validate -> observed trial -> publish promotes to active release
        // (`kind: "release"`), and a subsequent draft candidate must NOT shadow
        // the active release.
        await handle.runtime.run({
          trigger: { type: "user_input", content: "validate v1.0.2" },
        });
        const v102Ref = handle.resolveSkillHandle?.("grid.step_revised");
        assert.ok(v102Ref !== undefined);
        const exactView = await input.stores.registry.getExact(v102Ref, {
          actorId: "test",
          source: "test",
          permissions: ["registry.read", "registry.candidate.read"],
          readableNamespaces: ["gridworld"],
        });
        await input.stores.registry.recordTrial(
          {
            ref: v102Ref,
            outcome: "observed",
            environment: {
              gameVersion: { scheme: "gridworld.semver", value: "1.0.0" },
              environmentRevision: "rev-1",
            },
            evidenceRefs: ["execution:exec-trial-1"],
            mutationId: "m-trial-v102",
            expectedRevision: exactView.aggregateRevision,
          },
          {
            actorId: "test",
            source: "test",
            permissions: ["registry.read", "registry.candidate.read", "registry.evidence.trial"],
            readableNamespaces: ["gridworld"],
          }
        );
        await handle.runtime.run({
          trigger: { type: "user_input", content: "publish v1.0.2" },
        });
        assert.match(
          toolRepliesByCallId.get("tc_pub") ?? "",
          /"operation":"publish"/,
          `publish must succeed: replies=${JSON.stringify([...toolRepliesByCallId.entries()])}`
        );
        assert.equal(
          handle.resolveSkillHandle?.("grid.step_revised")?.version,
          "1.0.2",
          "published release must resolve unambiguously"
        );
        await handle.runtime.run({
          trigger: { type: "user_input", content: "draft v1.1.0 after publish" },
        });
        assert.equal(
          handle.resolveSkillHandle?.("grid.step_revised")?.version,
          "1.0.2",
          "post-publish draft candidate must not shadow active release"
        );
        assert.equal(
          handle.resolveSkillHandle?.("grid.step_revised@1.1.0"),
          undefined,
          "post-publish draft candidate must not be promoted into active index"
        );
        const context = {
          actorId: "test", source: "test", readableNamespaces: ["gridworld"],
          permissions: ["registry.read", "registry.candidate.read", "registry.evidence.trial"],
        } as const;
        const candidates = await input.stores.registry.listAuthorized({
          namespaces: ["gridworld"], includeCandidates: true,
        }, context);
        const candidate = candidates.find(item => item.skillId === "grid.step_revised" && item.version === "1.1.0");
        assert.ok(candidate);
        const { namespace, skillId, version, contentHash } = candidate;
        upgradeRef = { namespace, skillId, version, contentHash };
        await handle.runtime.run({ trigger: { type: "user_input", content: "validate upgrade" } });
        const upgrade = await input.stores.registry.getExact(upgradeRef, context);
        await input.stores.registry.recordTrial({
          ref: upgradeRef, outcome: "observed",
          environment: { gameVersion: { scheme: "gridworld.semver", value: "1.0.0" }, environmentRevision: "rev-1" },
          mutationId: "m-trial-upgrade", expectedRevision: upgrade.aggregateRevision,
        }, context);
        await handle.runtime.run({ trigger: { type: "user_input", content: "publish upgrade" } });
        assert.match(
          toolRepliesByCallId.get("tc_publish_upgrade") ?? "",
          /"operation":"publish"/,
          `upgrade publish must succeed: replies=${JSON.stringify([...toolRepliesByCallId.entries()])}`
        );
        for (const [identifier, expected] of [
          ["grid.step_revised", upgradeRef],
          ["gridworld/grid.step_revised", upgradeRef],
          ["grid.step_revised@1.0.2", v102Ref],
        ] as const) {
          assert.deepEqual(handle.resolveSkillHandle?.(identifier), expected, identifier);
        }
      } finally {
        await handle.close();
      }
      const restarted = await createSessionRuntime({ ...input, session: { sessionId: handle.sessionId } });
      try {
        for (const [identifier, expected] of [
          ["grid.step_revised", "1.1.0"],
          ["gridworld/grid.step_revised", "1.1.0"],
          ["grid.step_revised@1.0.2", "1.0.2"],
        ] as const) {
          assert.equal(restarted.resolveSkillHandle?.(identifier)?.version, expected, identifier);
        }
      } finally {
        await restarted.close();
      }
    });
  });

  it("normalizes unique epoch-suffixed observation IDs and surfaces factual session.last-run-handoff across Runs", async () => {
    assert.deepEqual(
      normalizeRunObservationIds([
        { id: "sensor:entities:1795611017719", summary: "sheep x2" },
        { id: "sensor:sounds:1795611015321", summary: "ambient" },
        { id: "dup:sensor:1795611017001", summary: "a" },
        { id: "dup:sensor:1795611017002", summary: "b" },
        { id: "mixed:slot", summary: "bare" },
        { id: "mixed:slot:1795611017003", summary: "suffixed" },
        { id: "adapter:sounds:100", summary: "short suffix kept" },
      ]),
      [
        { id: "sensor:entities", summary: "sheep x2" },
        { id: "sensor:sounds", summary: "ambient" },
        { id: "dup:sensor:1795611017001", summary: "a" },
        { id: "dup:sensor:1795611017002", summary: "b" },
        { id: "mixed:slot", summary: "bare" },
        { id: "mixed:slot:1795611017003", summary: "suffixed" },
        { id: "adapter:sounds:100", summary: "short suffix kept" },
      ]
    );

    await withRuntime(async (input) => {
      const moveSkill = GRIDWORLD_BASE_SKILLS.find(
        (entry) => entry.skillId === "grid.move_step"
      );
      assert.ok(moveSkill !== undefined);
      const definition = gridworldBaseDefinitionFor(moveSkill.skillId);
      await input.stores.registry.registerBase(
        {
          definition,
          providerRegistrationRevision: "r1",
          contract: definition.execution.contract,
          implementation: {
            bindingKey: moveSkill.bindingKey,
            implementationId: moveSkill.implementationId,
            implementationVersion: moveSkill.implementationVersion,
          },
          mutationId: "m-handoff-move-step",
          expectedRevision: 0,
        },
        {
          actorId: "installer",
          source: "test",
          providerId: "gridworld-package",
          permissions: ["registry.read", "registry.base.register"],
          readableNamespaces: ["gridworld"],
        }
      );

      let obsTick = 1_795_611_017_000;
      const hostWithDynamicObs = new Proxy(input.host, {
        get(target, property, receiver) {
          if (property === "readRunObservations") {
            return () => [
              {
                id: `gridworld:entities:${++obsTick}`,
                summary: `nearby marker tick=${obsTick}`,
                observedAt: obsTick,
              },
            ];
          }
          return Reflect.get(target, property, receiver);
        },
      });

      const seenRequests: ModelRequest[] = [];
      let callCount = 0;
      const model: ModelProvider = {
        id: "handoff-model",
        async generate(request) {
          seenRequests.push(request);
          callCount += 1;
          if (callCount === 1) {
            return {
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "tc-h-1",
                  name: "skill__execute",
                  arguments: {
                    skill: "grid.move_step",
                    inputs: { target: "east" },
                    thought: "Thought from the tool call.",
                  },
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
      };

      const wrappedL4: typeof input.stores.l4 = {
        ...input.stores.l4,
        async start(startInput) {
          return {
            kind: "accepted",
            executionId: startInput.executionId,
            status: "completed",
            summary: "moved east",
            revision: 1,
          };
        },
      };

      const handle = await createSessionRuntime({
        ...input,
        stores: { ...input.stores, l4: wrappedL4 },
        host: hostWithDynamicObs,
        includeThoughtArgument: true,
        model,
        shortActionWaitMs: 500,
      });
      try {
        await handle.runtime.run({
          trigger: { type: "user_input", content: "move toward farm" },
        });
        const run1Call1Text = seenRequests[0]?.messages.map((m) => m.content ?? "").join("\n") ?? "";
        assert.doesNotMatch(
          run1Call1Text,
          /session\.last-run-handoff/,
          "opening Run must not fabricate a prior Run handoff"
        );
        assert.match(
          run1Call1Text,
          /\[signal:gridworld:entities\]/,
          "epoch-suffixed observation ID must normalize to a stable slot ID"
        );
        assert.doesNotMatch(run1Call1Text, /gridworld:entities:1795611/);

        await handle.runtime.run({
          trigger: { type: "scheduled", reason: "wakeup" },
        });
        const run2Call1Text = seenRequests.at(-1)?.messages.map((m) => m.content ?? "").join("\n") ?? "";
        assert.match(
          run2Call1Text,
          /\[signal:session\.last-run-handoff\][\s\S]*trigger=user_input; outcome=completed; skillActions=grid\.move_step@east->completed; note="ok"/
        );
        assert.doesNotMatch(run2Call1Text, /note="Thought from the tool call\."/);
        assert.doesNotMatch(
          run2Call1Text,
          /gridworld:entities.*cleared/,
          "normalized observation slot must update in-place across Runs without leaving cleared tombstones"
        );
      } finally {
        await handle.close();
      }
    });
  });

  it("reuses only adapter facts after pure batches within one Run", async () => {
    await withRuntime(async (input) => {
      let reads = 0;
      let milestones = 0;
      const host: GameAdapterHost = Object.create(input.host);
      host.readRunObservations = () => [{
        id: "marker", summary: `Observed marker ${++reads}`, observedAt: 1_000,
      }];
      host.readProgression = () => ({
        status: "available", reached: ++milestones, total: 10, tracks: [], observedAt: 1_000,
      });
      const requests: string[] = [];
      const handle = await createSessionRuntime({
        ...adapterPollingSession(input),
        host,
        contextState: { enabled: true, agenda: { store: createAgendaStore({ clock: input.clock }) } },
        getActiveContinuation: () => requests.length === 2
          ? { executionId: "queued-17", skillLabel: "sample/observe@1" }
          : null,
        model: {
          id: "adapter-facts",
          async generate(request) {
            requests.push(request.messages.map(message => message.content).join("\n"));
            const metadata = { providerId: "fake", model: request.model };
            if (requests.length === 2) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  { id: "work", name: "context__workspace", arguments: { operation: "list" } },
                  { id: "agenda", name: "context__agenda", arguments: { operation: "list" } },
                  { id: "refs", name: "resource__query", arguments: { source: "memory", query: "marker" } },
                ],
                metadata,
              };
            }
            return { finishReason: "stop", content: "done", metadata };
          },
        },
      });
      try {
        for (const [content, expected] of [["seed", 1], ["review", 2], ["next", 3]] as const) {
          await handle.runtime.run({ trigger: { type: "user_input", content } });
          assert.deepEqual([reads, milestones], [expected, expected], content);
        }
        assert.equal(requests.length, 4);
        assert.partialDeepStrictEqual(
          handle.observer.history().find(event => event.kind === "tool:batch_after")?.payload,
          { callCount: 3, statusCounts: { completed: 3 } },
          "workspace, agenda and resource query must all complete"
        );
        assert.match(requests[1]!, /session\.last-run-handoff/);
        assert.doesNotMatch(requests[1]!, /session\.in-flight-execution/);
        assert.doesNotMatch(requests[2]!, /session\.last-run-handoff/);
        assert.match(requests[2]!, /session\.in-flight-execution[^]*queued-17/);
        assert.match(requests[2]!, /Observed marker 2/);
        assert.match(requests[2]!, /2\/10 reached/);
        assert.match(requests[3]!, /Observed marker 3/);
        assert.match(requests[3]!, /3\/10 reached/);
        assert.doesNotMatch(requests[3]!, /session\.in-flight-execution/);
      } finally {
        await handle.close();
      }
    });
  });

  it("renders observed counts without inventing capacity or completion ratios", async () => {
    await withRuntime(async (input) => {
      const host: GameAdapterHost = Object.create(input.host);
      host.readProgression = () => ({
        status: "available", presentation: "counts", reached: 3, total: 3, observedAt: 1_000,
        tracks: [
          { id: "sites", label: "Sites", reached: 3, total: 3 },
          { id: "visits", label: "Visits", reached: 0, total: 0 },
        ],
      });
      const requests: ModelRequest[] = [];
      const handle = await createSessionRuntime({
        ...adapterPollingSession(input), host,
        model: {
          id: "observed-counts",
          async generate(request) {
            requests.push(request);
            return { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      try {
        await handle.runtime.run({ trigger: { type: "user_input", content: "read counts" } });
        const prompt = requests[0]!.messages.map(m => m.content).join("\n");
        assert.match(prompt, /Sites 3; Visits 0/);
        assert.doesNotMatch(prompt, /Sites 3\/3|3\/3 reached|Visits 0\/0/);
      } finally {
        await handle.close();
      }
    });
  });

  it("limits adapter snapshot reuse to non-empty pure batches", async (t) => {
    const workspace = { id: "work", name: "context__workspace", arguments: { operation: "list" } };
    const execute = { id: "act", name: "skill__execute", arguments: { skill: "grid.move_step", inputs: { target: "east" } } };
    for (const [label, toolCalls, expected] of [
      ["memory and context tools", [
        { id: "artifact", name: "context__read", arguments: { ref: "art_1" } },
        { id: "record", name: "memory__record", arguments: { kind: "semantic", claim: "hypothesis", category: "marker", content: "A possible marker." } },
        { id: "retire", name: "memory__retire", arguments: { target: "doc_1", reason: "superseded" } },
        { id: "read", name: "resource__read", arguments: { ref: "doc_1" } },
      ], 1],
      ["skill", [execute], 2],
      ["read-only skill", [execute], 2],
      ["sequence", [{ id: "seq", name: "skill__sequence", arguments: { steps: [{ id: "step", ...execute.arguments }] } }], 2],
      ["mixed", [workspace, execute], 2],
      ...["world__status", "skill__result", "skill__queue_next", "session__schedule_wakeup",
        "capability__list", "blueprint__plan", "learning__review", "context__commit", "unknown__tool",
      ].map(name => [name, [{ id: "probe", name, arguments: {} }], 2] as const),
    ] as const) {
      await t.test(label, async () => withRuntime(async (input) => {
        const skill = await registerMoveStep(input.stores);
        const { baseRegistration } = await input.stores.registry.getExact(skill, {
          actorId: "installer", source: "test", permissions: ["registry.read"], readableNamespaces: ["gridworld"],
        });
        assert.ok(baseRegistration);
        let observations = 0;
        let progression = 0;
        const host: GameAdapterHost = Object.create(input.host);
        host.readRunObservations = () => {
          observations++;
          return [];
        };
        host.readProgression = () => {
          progression++;
          return undefined;
        };
        const requests: ModelRequest[] = [];
        const handle = await createSessionRuntime({
          ...adapterPollingSession(input),
          host,
          // A rejected dispatch produces no world events that could mask the batch policy.
          stores: {
            ...input.stores,
            l4: {
              ...input.stores.l4,
              async start({ executionId }) {
                return { kind: "rejected", executionId, code: "busy", reason: "adapter busy" };
              },
            },
          },
          baseImplementations: {
            entries: input.baseImplementations.entries.map(entry =>
              entry.identity.bindingKey === baseRegistration.implementation.bindingKey ? {
                ...entry, readOnly: label === "read-only skill",
                identity: { ...entry.identity, registrationId: baseRegistration.registrationId },
              } : entry),
          },
          model: {
            id: "batch-probe",
            async generate(request) {
              requests.push(request);
              const metadata = { providerId: "fake", model: request.model };
              return requests.length === 1
                ? { finishReason: "tool_calls", toolCalls: [...toolCalls], metadata }
                : { finishReason: "stop", content: "done", metadata };
            },
          },
        });
        try {
          await handle.runtime.run({ trigger: { type: "user_input", content: label } });
          assert.equal(requests.length, 2);
          assert.partialDeepStrictEqual(
            handle.observer.history().find(event => event.kind === "tool:batch_after")?.payload,
            { callCount: toolCalls.length }, label
          );
          if (label === "read-only skill") {
            assert.ok(requests[0]!.messages.some(m => m.content?.includes("[RO] grid.move_step")));
          }
          assert.deepEqual([observations, progression], [expected, expected], label);
          assert.doesNotMatch(requests[1]!.messages.map(m => m.content).join("\n"), /\[signal:adapter:progression\]/);
        } finally {
          await handle.close();
        }
      }));
    }
  });

  it("invalidates the adapter snapshot on incoming facts or lost readiness during a pure batch", async (t) => {
    for (const [change, revisions] of [
      ["no feed", [1, 1, 1]],
      ["empty feed", [1, 1, 1]],
      ["resubscribe", [1, 2, 2]],
      ["observation", [1, 2, 2]],
      ["adapter event", [1, 2, 2]],
      ["execution", [1, 2, 2]],
      ["disconnect", [1, 2, 3]],
    ] as const) {
      await t.test(change, async () => withRuntime(async (input) => {
        let receive: ((batch: WorldObservationBatch) => void) | undefined;
        let publish: ((raw: unknown) => void | Promise<void>) | undefined;
        const eventSource: NonNullable<GameAdapterHost["eventSource"]> = {
          source: {
            id: "test-events",
            async subscribe(listener) {
              publish = listener;
              return () => { publish = undefined; };
            },
          },
          createNormalizer: sessionId => ({ normalize: () => ({
            id: "new-event", type: "changed", sessionId, gameId: "gridworld", source: "test-events",
            category: "world", summary: "Marker changed", timestamp: 1_000, urgency: "low", handlingHint: "passive", payload: {},
          }) }),
        };
        let ready = true;
        let observations = 0;
        let progression = 0;
        const host: GameAdapterHost = Object.assign(Object.create(input.host), { eventSource });
        host.subscribeObservations = change === "no feed" ? undefined : listener => {
          receive = listener;
          return () => { receive = undefined; };
        };
        host.readHealth = () => ({ state: ready ? "ready" : "disconnected", since: 1_000 });
        host.readRunObservations = () => [{
          id: "marker", source: "markers", summary: `Marker revision ${++observations}`, observedAt: 1_000,
        }];
        host.readProgression = () => ({
          status: "partial", reached: ++progression, total: 5, observedAt: 1_000,
          tracks: [{ id: "marks", label: "Marks", reached: 1, total: 2 }], recentUnlocks: ["First"],
        });
        const listeners = new Set<(event: SkillExecutionLifecycleEvent) => void>();
        const requests: string[] = [];
        const handle = await createSessionRuntime({
          ...adapterPollingSession(input),
          host,
          leaseManager: createLeaseManager(host),
          stores: {
            ...input.stores,
            l4: {
              ...input.stores.l4,
              subscribe(listener) {
                listeners.add(listener);
                return () => { listeners.delete(listener); };
              },
            },
          },
          model: {
            id: "adapter-change",
            async generate(request) {
              requests.push(request.messages.map(m => m.content).join("\n"));
              const metadata = { providerId: "fake", model: request.model };
              if (requests.length === 2) ready = true;
              return requests.length < 3
                ? { finishReason: "tool_calls", toolCalls: [{
                    id: `work-${requests.length}`, name: "context__workspace", arguments: { operation: "list" },
                  }], metadata }
                : { finishReason: "stop", content: "done", metadata };
            },
          },
        });
        const unsubscribe = handle.observer.subscribe(({ kind }) => {
          const delivery = change === "observation" ? "tool:batch_before" : "tool:batch_after";
          if (kind !== delivery || requests.length !== 1) return;
          if (change === "resubscribe") handle.resubscribeObservations?.();
          if (change === "disconnect") ready = false;
          if (change === "adapter event") void publish?.("changed");
          if (change === "execution") {
            for (const listener of listeners) listener({
              eventId: "terminal", executionId: `queued_${handle.sessionId}_1`, revision: 1, occurredAt: 1_000,
              type: "completed", status: "completed", summary: "Finished", resultRefs: [],
            });
          }
          if (change === "observation" || change === "empty feed") {
            const world = { adapterId: "gridworld", gameId: "gridworld", worldId: WORLD.worldId, generation: WORLD.generation };
            receive?.({ world, observations: change === "empty feed" ? [] : [{
              observationId: "new-marker", world, kind: "assertion", origin: "observed", observedAt: 1_000, recordedAt: 1_000,
              source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 1_000 }, evidenceRefs: [],
              subject: { kind: "entity", entityId: "agent", worldId: WORLD.worldId, generation: WORLD.generation },
              property: { namespace: "gridworld", name: "marker" }, value: { type: "number", value: 2 },
            }] });
          }
        });
        try {
          assert.ok((change === "no feed" || receive) && publish && listeners.size > 0);
          await handle.runtime.run({ trigger: { type: "user_input", content: change } });
          assert.equal(requests.length, 3);
          assert.deepEqual([observations, progression], [revisions[2], revisions[2]], change);
          revisions.forEach((revision, index) => {
            const label = `${change}, step ${index + 1}`;
            assert.deepEqual(requests[index]!.match(/Marker revision \d+/g), [`Marker revision ${revision}`], label);
            assert.deepEqual(requests[index]!.match(/\d+\/5 reached/g), [`${revision}/5 reached`], label);
            assert.ok(requests[index]!.includes(`${revision}/5 reached | Marks 1/2 | recent: First`), label);
          });
        } finally {
          unsubscribe();
          await handle.close();
        }
      }));
    }
  });

  it("emits session.last-run-handoff on Step 1 only and restores it on the next Run's Step 1", async () => {
    await withRuntime(async (input) => {
      const seenRequests: ModelRequest[] = [];
      let call = 0;
      const model: ModelProvider = {
        id: "handoff-step-model",
        async generate(request) {
          seenRequests.push(request);
          call += 1;
          if (call === 2) {
            // Run 2 Step 1: a read-only tool result adds a second step.
            return {
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "tc-run2-step1",
                  name: "capability__list",
                  arguments: {},
                },
              ],
              metadata: { providerId: "fake", model: request.model },
            };
          }
          return {
            finishReason: "stop",
            content: `done ${call}`,
            metadata: { providerId: "fake", model: request.model },
          };
        },
      };

      const handle = await createSessionRuntime({
        ...input,
        model,
      });
      try {
        // Run 1 establishes the prior-Run handoff with a single step.
        await handle.runtime.run({
          trigger: { type: "user_input", content: "first run" },
        });
        // Run 2 is multi-step, so it can show Step 1 vs Step 2 behavior.
        await handle.runtime.run({
          trigger: { type: "scheduled", reason: "wakeup" },
        });
        // Run 3 has a single step and must see the handoff again on Step 1.
        await handle.runtime.run({
          trigger: { type: "scheduled", reason: "wakeup" },
        });

        const text = (index: number): string =>
          seenRequests[index]?.messages
            .map((message) => message.content ?? "")
            .join("\n") ?? "";
        assert.equal(seenRequests.length, 4);
        assert.doesNotMatch(
          text(0),
          /session\.last-run-handoff/,
          "Run 1 Step 1 must not fabricate a prior-Run handoff"
        );
        assert.match(
          text(1),
          /\[signal:session\.last-run-handoff\]/,
          "Run 2 Step 1 must surface the prior-Run handoff"
        );
        assert.doesNotMatch(
          text(2),
          /session\.last-run-handoff/,
          "Run 2 Step 2 must omit the handoff already seen on Step 1"
        );
        assert.match(
          text(3),
          /\[signal:session\.last-run-handoff\]/,
          "Run 3 Step 1 must surface the latest prior-Run handoff again"
        );
      } finally {
        await handle.close();
      }
    });
  });

  it("carries late skill outcomes and visible notes across an empty scheduled run", async (t) => {
    for (const [status, summary, expectedAction, queueThought, expectedNote] of [
      ["failed", "blocked: cannot step into wall", "grid.move_step@east->failed:blocked", undefined, "Go east, then check the relay."],
      ["completed", "Moved east.", "grid.move_step@east->completed", "  Next, check\tthe relay. ", "Next, check the relay."],
    ] as const) {
      await t.test(status, async () => withRuntime(async (input) => {
        const skill = await registerMoveStep(input.stores);
        const workspaceStore = createWorkingContextStore({
          persistence: createInMemoryWorkingContextPersistence(),
          clock: () => 1_000,
        });
        const events = new EventEmitter<{ lifecycle: [SkillExecutionLifecycleEvent]; wakeup: [] }>();
        const contexts: string[] = [];
        let executionId: string | undefined;
        const queue = createContinuationQueue();
        const queueTool = createQueueNextTool({
          queue,
          sessionKey: "handoff-fixture",
          resolveHandle: () => skill,
          validateSkill: async () => ({ ok: true }),
          currentScopeEpoch: () => "current",
          hasActiveExecution: async () => executionId !== undefined,
          includeThoughtArgument: true,
        });
        const actionCalls: ToolCall[] = [{
          id: "step",
          name: "skill__execute",
          arguments: { skill: "grid.move_step", inputs: { target: "east" }, thought: "  Go east,\n then check the relay.  " },
        }];
        if (queueThought !== undefined) {
          actionCalls.push(
            { id: "stage", name: queueTool.name, arguments: { skill: "grid.move_step", inputs: { target: "north" }, thought: queueThought } },
            { id: "read", name: queueTool.name, arguments: { operation: "read", thought: "  " } },
          );
        }
        const handle = await createSessionRuntime({
          ...input,
          profiles: {
            ...input.profiles,
            fast: {
              ...input.profiles.fast,
              context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 32_000 } },
            },
          },
          additionalTools: [queueTool],
          additionalResidentToolNames: [queueTool.name],
          includeThoughtArgument: true,
          shortActionWaitMs: 0,
          contextState: { enabled: true, workspace: { store: workspaceStore } },
          stores: {
            ...input.stores,
            l4: {
              ...input.stores.l4,
              subscribe(listener) {
                events.on("lifecycle", listener);
                return () => events.off("lifecycle", listener);
              },
              async start(request) {
                executionId = request.executionId;
                return { kind: "accepted", executionId, status: "running", summary: "Step started." };
              },
            },
          },
          model: {
            id: "handoff-model",
            async generate(request) {
              const context = request.messages.map((message) => message.content ?? "").join("\n");
              contexts.push(context);
              const metadata = { providerId: "fake", model: request.model };
              if (contexts.length === 1) {
                return {
                  finishReason: "tool_calls",
                  content: "",
                  reasoningContent: "Private plan from the action run.",
                  toolCalls: actionCalls,
                  metadata,
                };
              }
              return {
                finishReason: "stop",
                content: contexts.length === 3 ? "  Recheck\t the east relay.  " : " \n ",
                reasoningContent: "Private plan from the check-in.",
                metadata,
              };
            },
          },
        });
        try {
          await workspaceStore.create({ sessionId: handle.sessionId, goal: "Survey the north route", horizon: "stage" });
          const workspace = await workspaceStore.getActive(handle.sessionId);
          assert.ok(workspace);
          const started = await handle.runtime.run({ trigger: { type: "user_input", content: "Check the route." } });
          assert.equal(started.endReason, "external_handoff");
          if (queueThought !== undefined) {
            const transcript = await input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
            assert.equal(queue.peek("handoff-fixture")?.skill.skillId, "grid.move_step", JSON.stringify(
              transcript.filter(({ message }) => message.role === "tool").map(({ message }) => message.content)
            ));
          }
          assert.ok(executionId);
          const bystander = await handle.runtime.run({ trigger: { type: "scheduled", reason: "pre_plan" } });
          assert.equal(bystander.toolCallCount, 0);
          const stop = handle.observer.subscribe((event) => {
            if (event.kind === "wakeup_run_finished") events.emit("wakeup");
          });
          const finished = once(events, "wakeup", { signal: AbortSignal.timeout(5_000) });
          events.emit("lifecycle", {
            eventId: "step-ended", executionId, revision: 2, occurredAt: 1_001,
            type: status, status, summary, resultRefs: ["test:report"],
          });
          await finished;
          stop();
          const handoff = readRenderedHandoff(contexts[2]);
          assert.equal(handoff, [
            "Recent runs (factual continuity, not mandatory):",
            "- trigger=scheduled:pre_plan; outcome=completed; skillActions=none",
            `- trigger=user_input; outcome=completed; skillActions=${expectedAction}; note="${expectedNote}"`,
          ].join("\n"));
          assert.match(contexts[2] ?? "", /Active focus \(authoritative goal,[\s\S]*Goal: Survey the north route/);
          await handle.runtime.run({ trigger: { type: "user_input", content: "Check status." } });
          const afterWakeup = readRenderedHandoff(contexts[3]);
          assert.equal(afterWakeup, [
            "Recent runs (factual continuity, not mandatory):",
            `- trigger=game_event:execution_${status}; outcome=completed; skillActions=none; note="Recheck the east relay."`,
            `- trigger=user_input; outcome=completed; skillActions=${expectedAction}; note="${expectedNote}"`,
          ].join("\n"));
          assert.doesNotMatch([handoff, afterWakeup].join("\n"), /Private plan/);
          assert.deepEqual(await workspaceStore.getActive(handle.sessionId), workspace);
        } finally {
          await handle.close();
        }
      }));
    }
  });

  it("compacts repeated action facts and sequence IDs in the Step 1 handoff", async () => {
    await withRuntime(async (input) => {
      const skill = await registerMoveStep(input.stores);
      const contexts: string[] = [];
      let failureCode = "blocked";
      let nextCall = 0;
      let toolCalls: readonly ToolCall[] = [
        {
          id: "sequence",
          name: "skill__sequence",
          arguments: { steps: [{ id: "step", skill, inputs: { target: "east" } }] },
        },
        ...["first-attempt", "second-attempt"].map((id) => ({
          id,
          name: "skill__execute",
          arguments: { skill: "grid.move_step", inputs: { target: "east" } },
        })),
      ];
      const handle = await createSessionRuntime({
        ...input,
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            maxModelCalls: 8,
            context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 64_000 } },
          },
          // The scripted retry runs can enter deliberate mode after repeated failures.
          deliberate: { ...input.profiles.deliberate, maxModelCalls: 8 },
        },
        shortActionWaitMs: 500,
        stores: {
          ...input.stores,
          l4: {
            ...input.stores.l4,
            async start(request) {
              return {
                kind: "accepted",
                executionId: request.executionId,
                status: "failed",
                summary: `${failureCode}: cannot step into wall`,
                revision: 1,
              };
            },
          },
        },
        model: {
          id: "handoff-model",
          async generate(request) {
            contexts.push(request.messages.map((message) => message.content ?? "").join("\n"));
            const metadata = { providerId: "fake", model: request.model };
            const toolCall = toolCalls[nextCall++];
            return toolCall === undefined
              ? { finishReason: "stop", content: "East route blocked.", metadata }
              : { finishReason: "tool_calls", toolCalls: [toolCall], metadata };
          },
        },
      });
      try {
        await handle.runtime.run({ trigger: { type: "user_input", content: "Check the east route." } });
        nextCall = 0;
        toolCalls = [{ id: "status", name: "world__status", arguments: {} }];
        await handle.runtime.run({ trigger: { type: "scheduled", reason: "recheck" } });
        const handoff = readRenderedHandoff(contexts[4]);
        assert.ok(handoff);
        assert.doesNotMatch(
          contexts[5] ?? "",
          /session\.last-run-handoff/,
          "Step 2 of the same Run must not re-send the handoff seen on Step 1"
        );
        assert.match(handoff, /trigger=user_input; outcome=completed; skillActions=seq\(grid\.move_step\)->failed:blocked, grid\.move_step@east->failed:blocked x2; note="East route blocked\."/, `${handoff.length} chars: ${handoff}`);

        failureCode = "route_geometry_invalid_at_selected_point";
        for (const reason of ["survey", "resurvey"]) {
          nextCall = 0;
          toolCalls = ["east", "north", "east"].map((target, index) => ({
            id: `${reason}-${index}`,
            name: "skill__execute",
            arguments: { skill: "grid.move_step", inputs: { target } },
          }));
          const result = await handle.runtime.run({
            trigger: { type: "scheduled", reason: `${reason}-${"long-trigger-".repeat(10)}` },
          });
          assert.equal(result.status, "completed", `${reason}: ${result.endReason} after ${result.modelCallCount} calls`);
        }
        toolCalls = [];
        await handle.runtime.run({ trigger: { type: "user_input", content: "Check continuity." } });
        const bounded = readRenderedHandoff(contexts.at(-1));
        assert.ok(bounded && bounded.length <= 550, bounded);
        const [, latest, prior, oldest] = bounded.split("\n");
        assert.match(
          latest ?? "",
          /trigger=scheduled:resurvey.*; outcome=completed; skillActions=…, grid\.move_step@east->failed:route_geometry_invalid_at_selected_point(?:;|$)/,
        );
        assert.match(
          prior ?? "",
          /trigger=scheduled:survey.*; outcome=completed; skillActions=…, grid\.move_step@east->failed:route_geometry_invalid_at_selected_point(?:;|$)/,
        );
        assert.match(oldest ?? "", /trigger=scheduled:recheck; outcome=completed; skillActions=none; note="East route blocked\."/);

        // Long failure reasons must still honor the 550-char cap while preserving the skill label.
        failureCode = `route_geometry_invalid_${"detail_".repeat(14)}end`;
        nextCall = 0;
        toolCalls = ["east", "north"].map((target, index) => ({
          id: `overflow-${index}`,
          name: "skill__execute",
          arguments: { skill: "grid.move_step", inputs: { target } },
        }));
        await handle.runtime.run({
          trigger: { type: "scheduled", reason: `overflow-${"long-trigger-".repeat(10)}` },
        });
        toolCalls = [];
        await handle.runtime.run({ trigger: { type: "user_input", content: "Check hard cap." } });
        const capped = readRenderedHandoff(contexts.at(-1));
        assert.ok(capped && capped.length <= 550, `${capped?.length} chars: ${capped}`);
        assert.match(capped.split("\n")[1] ?? "", /grid\.move_step/);
      } finally {
        await handle.close();
      }
    });
  });

  it("keeps the handoff to the latest three substantive runs and bounds long notes", async () => {
    await withRuntime(async (input) => {
      const steps = [
        ["first", "First intent.", [], []],
        ["second", "Second intent.", ["first"], []],
        ["third", "Third intent.", ["second", "first"], []],
        ["fourth", "Fourth intent.", ["third", "second"], ["first"]],
        ["fifth", "Fifth intent.", ["fourth", "third"], ["second", "first"]],
        ["idle_heartbeat", "", ["fifth", "fourth"], ["third", "second", "first"]],
      ] as const;
      const contexts: string[] = [];
      const handle = await createSessionRuntime({
        ...input,
        model: {
          id: "handoff-model",
          async generate(request) {
            const content = steps[contexts.length]?.[1] ?? "";
            contexts.push(request.messages.map((message) => message.content ?? "").join("\n"));
            return {
              finishReason: "stop",
              content: content ? `${content} ${"surplus detail ".repeat(20)}` : "",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        for (const [reason, content] of steps) {
          await handle.runtime.run({
            trigger: { type: "scheduled", reason: content ? `${reason}-${"long-trigger-".repeat(5)}` : reason },
          });
        }
        await handle.runtime.run({ trigger: { type: "user_input", content: "Check continuity." } });
        for (const [index, [reason, content, priorRuns, excludedRuns]] of steps.entries()) {
          const handoff = readRenderedHandoff(contexts[index + 1]);
          assert.ok(handoff, reason);
          assert.ok(handoff.length <= 550, `${reason}: ${handoff.length} chars`);
          const [, latest, ...rest] = handoff.split("\n");
          assert.ok(latest?.includes(`trigger=scheduled:${reason}`), handoff);
          if (content) {
            const note = latest.match(/; note="([^"]+)"/)?.[1];
            assert.ok(note && note.startsWith(content), handoff);
            assert.ok(note.length <= 140 && note.endsWith("…"), note);
          }
          const prior = rest.flatMap((line) => {
            const trigger = /^- trigger=scheduled:(\w+)/.exec(line)?.[1];
            return trigger === undefined ? [] : [trigger];
          });
          assert.deepEqual(prior, priorRuns, reason);
          for (const excluded of excludedRuns) {
            assert.ok(!handoff.includes(`trigger=scheduled:${excluded}`), handoff);
          }
        }
      } finally {
        await handle.close();
      }
    });
  });

  it("propagates BaseSkillImplementation.readOnly into TrustedBindingView for JS verify fail-fast resolution", async () => {
    for (const [label, implState, expectOk, errorPattern] of [
      ["writable base binding denies verify at resolution", false, false, /read-only binding/],
      ["read-only base binding permits verify at resolution", true, true, undefined],
      ["missing base implementation reports unavailable instead of available", null, false, /unavailable/],
    ] as const) {
      await withRuntime(async (input) => {
        const baseSkill = GRIDWORLD_BASE_SKILLS.find(
          (entry) => entry.skillId === "grid.move_step",
        );
        assert.ok(baseSkill !== undefined);
        const baseDef = gridworldBaseDefinitionFor(baseSkill.skillId);
        const registered = await input.stores.registry.registerBase(
          {
            definition: baseDef,
            providerRegistrationRevision: "r1",
            contract: baseDef.execution.contract,
            implementation: {
              bindingKey: baseSkill.bindingKey,
              implementationId: baseSkill.implementationId,
              implementationVersion: baseSkill.implementationVersion,
            },
            mutationId: `m-base-ro-${String(implState)}`,
            expectedRevision: 0,
          },
          {
            actorId: "installer",
            source: "test",
            providerId: "gridworld-package",
            permissions: ["registry.read", "registry.base.register"],
            readableNamespaces: ["gridworld"],
          },
        );
        const baseRef = registered.ref;
        const jsCandidate = await input.stores.registry.createCandidate(
          {
            definition: {
              kind: "derived" as const,
              namespace: "gridworld",
              skillId: "grid.checked_move",
              version: "1.0.0",
              gameVersionRequirement: {
                type: "exact" as const,
                scheme: "gridworld.semver",
                value: "1.0.0",
              },
              description: "JS skill verifying via base skill.",
              inputContract: { id: "ludens.core/derived", version: "1.0.0" },
              outputContract: { id: "ludens.core/derived", version: "1.0.0" },
              execution: {
                type: "derived" as const,
                artifact: {
                  id: "grid.checked_move",
                  version: "1.0.0",
                  content: JSON.stringify({
                    format: "ludens.skill-js",
                    schemaVersion: 1,
                    dependencies: { step: baseRef },
                    code: "const r = await api.call('step', { target: 'east' }); return { skill: 'grid.checked_move', ok: r.ok };",
                    verify:
                      "const r = await api.call('step', { target: 'east' }); return { ok: r.ok };",
                  }),
                },
              },
              dependencyRefs: [baseRef],
              lineage: { relation: "derived-from" as const, sources: [baseRef] },
            },
            changeSummary: "JS verify binding readOnly test",
            mutationId: `m-js-ro-${String(implState)}`,
            expectedRevision: 0,
          },
          {
            actorId: "agent:ses",
            source: "test",
            permissions: ["registry.read", "registry.candidate.write"],
            readableNamespaces: ["gridworld"],
          },
        );
        const wrappedLeaseManager = {
          ...input.leaseManager,
          acquire(req: Parameters<typeof input.leaseManager.acquire>[0]) {
            const lease = input.leaseManager.acquire(req);
            return {
              ...lease,
              skillAdapterPort: {
                ...lease.skillAdapterPort,
                async getBaseImplementation(
                  identity: Parameters<
                    typeof lease.skillAdapterPort.getBaseImplementation
                  >[0],
                ) {
                  if (implState === null) return null;
                  const raw =
                    await lease.skillAdapterPort.getBaseImplementation(
                      identity,
                    );
                  if (raw === null) return null;
                  return { ...raw, readOnly: implState };
                },
              },
            };
          },
        };
        const handle = await createSessionRuntime({
          ...input,
          // Mirror production createPackageBaseImplementations placeholders,
          // which carry identity only and omit readOnly until resolved from the
          // live adapter implementation via lease.skillAdapterPort.
          baseImplementations: {
            entries: input.baseImplementations.entries.map((entry) => ({
              identity: entry.identity,
              invoke: entry.invoke,
            })),
          },
          leaseManager: wrappedLeaseManager,
          model: {
            id: "fake",
            async generate(request) {
              return {
                finishReason: "stop",
                content: "ok",
                metadata: { providerId: "fake", model: request.model },
              };
            },
          },
        });
        try {
          const reflexContracts = await handle.listReflexSkillContracts?.();
          const moveContract = reflexContracts?.find(
            (contract) => contract.ref.skillId === "grid.move_step",
          );
          assert.ok(moveContract !== undefined, `${label}: reflex contract missing`);
          assert.equal(
            moveContract.readOnly,
            implState === true,
            `${label}: listReflexSkillContracts must reflect live adapter readOnly`,
          );
          const checked = await handle.validateQueuedSkill?.(
            jsCandidate.ref,
            {},
          );
          assert.equal(checked?.ok, expectOk, label);
          if (!expectOk && checked !== undefined && !checked.ok && errorPattern !== undefined) {
            assert.match(checked.message, errorPattern, label);
          }
        } finally {
          await handle.close();
        }
      });
    }
  });

  it("wires current workspace needs and observed expenditure into cognitive__analyze economics context", async () => {
    await withRuntime(async (input) => {
      const persistence = createInMemoryWorkingContextPersistence();
      const workspaceStore = createWorkingContextStore({
        persistence,
        clock: () => 1_000,
      });
      let modelCalls = 0;
      let runAnalyzed = false;
      const toolResults: string[] = [];
      let systemMessages = "";
      let observed = false;
      const handle = await createSessionRuntime({
        ...input,
        readObservedExpenditureBaseline: () => observed ? {
          projectWorkspaceId: "survey-project", closedStagesWithoutMilestone: 3,
          totalOnlineMs: 90_000, reworkAndUpkeepOnlineMs: 10_000, totalMovementOnlineMs: 0,
          totalKnownCommuteM: 0, detourCount: 0, setbackCount: 1, topLosses: [],
        } : undefined,
        profiles: buildReasoningProfiles({
          provider: "fake",
          models: { fast: "fast-model", deliberate: "deliberate-model" },
          fast: {
            ...DEFAULT_FAST_REASONING_TEMPLATE,
            maxModelCalls: 4,
            context: {
              ...DEFAULT_FAST_REASONING_TEMPLATE.context,
              budget: {
                ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
                maxInputTokens: 40_000,
              },
            },
          },
          deliberate: {
            ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
            maxModelCalls: 4,
          },
        }),
        contextState: {
          enabled: true,
          workspace: { store: workspaceStore },
          projection: { minProjectedChars: 16_384 },
        },
        model: {
          id: "fake",
          async generate(request) {
            modelCalls += 1;
            if (modelCalls === 1) {
              systemMessages = request.messages
                .map((m) => m.content ?? "")
                .join("\n");
            }
            const hasCognitiveAnalyze = (request.tools ?? []).some(
              (tool) => tool.name === "cognitive__analyze"
            );
            if (!hasCognitiveAnalyze) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: `call-load-cog-${modelCalls}`,
                    name: "system_tools__load",
                    arguments: { packageId: "cognitive-learning" },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            if (!runAnalyzed) {
              runAnalyzed = true;
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: `call-econ-${modelCalls}`,
                    name: "cognitive__analyze",
                    arguments: {
                      operation: "context",
                      moduleIds: ["economics"],
                      inputRefs: [],
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            runAnalyzed = false;
            const lastTool = [...request.messages]
              .reverse()
              .find((m) => m.role === "tool" && typeof m.content === "string");
            if (lastTool?.content !== undefined) {
              toolResults.push(lastTool.content);
            }
            return {
              finishReason: "stop",
              content: "done",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        // Run 1: no active workspace -> economics has no workspace requirements yet.
        await handle.runtime.run({
          trigger: { type: "user_input", content: "check economics before workspace" },
        });
        assert.match(systemMessages, /load cognitive-learning \(cognitive__analyze\) on demand/);
        assert.equal(toolResults.length, 1);
        assert.doesNotMatch(toolResults[0]!, /economic-project-need-1/);
        assert.doesNotMatch(toolResults[0]!, /economic\.expenditure\.baseline/);

        const parent = await workspaceStore.create({
          sessionId: handle.sessionId, horizon: "project", goal: "Maintain reserves",
        });
        await persistence.save(handle.sessionId, { formatVersion: 1, operations: [], workspace: { ...parent,
          needs: [{ resource: "ORE", quantity: 40 }, { resource: "fiber", quantity: 12 }] } });
        const stage = await workspaceStore.create({
          sessionId: handle.sessionId,
          goal: "Gather baseline resources",
          horizon: "stage",
          parentWorkspaceId: parent.workspaceId,
          needs: [{ resource: "ore", quantity: 8, note: "smelt tools" }],
        });
        observed = true;
        await handle.runtime.run({
          trigger: { type: "user_input", content: "check economics with workspace" },
        });
        assert.equal(toolResults.length, 2);
        assert.match(toolResults[1]!, /Observed expenditure for survey-project/);
        assert.match(toolResults[1]!, /economic-project-need-1/);
        assert.match(toolResults[1]!, /ore \(need-1\)/);
        assert.match(toolResults[1]!, /fiber \(need-2\)/);
        assert.doesNotMatch(toolResults[1]!, /need-3/);
        await workspaceStore.setLifecycle({ sessionId: handle.sessionId, workspaceId: stage.workspaceId,
          expectedRevision: stage.revision, lifecycle: "closed", operationId: "finish-stage" });
        assert.equal(await workspaceStore.getActive(handle.sessionId), null);
        observed = false;
        await handle.runtime.run({ trigger: { type: "user_input", content: "Check the standing reserve." } });
        assert.match(toolResults[2]!, /fiber \(need-2\)/);
        assert.doesNotMatch(toolResults[2]!, /economic\.expenditure\.baseline/);
      } finally {
        await handle.close();
      }
    });
  });

  it("exposes optional focusRef on skill__execute and surfaces session.focus-alignment-facts on unaligned streak", async () => {
    await withRuntime(async (input) => {
      const moveSkill = GRIDWORLD_BASE_SKILLS.find(
        (entry) => entry.skillId === "grid.move_step"
      );
      assert.ok(moveSkill !== undefined);
      const moveDefinition = gridworldBaseDefinitionFor(moveSkill.skillId);
      const statusDefinition = {
        ...moveDefinition,
        skillId: "grid.status",
        description: "Read-only status check.",
      };
      for (const [index, definition] of [moveDefinition, statusDefinition].entries()) {
        await input.stores.registry.registerBase(
          {
            definition,
            providerRegistrationRevision: "r1",
            contract: definition.execution.contract,
            implementation: {
              bindingKey: moveSkill.bindingKey,
              implementationId: moveSkill.implementationId,
              implementationVersion: moveSkill.implementationVersion,
            },
            mutationId: `m-focus-align-${index}`,
            expectedRevision: 0,
          },
          {
            actorId: "installer",
            source: "test",
            providerId: "gridworld-package",
            permissions: ["registry.read", "registry.base.register"],
            readableNamespaces: ["gridworld"],
          }
        );
      }
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(),
      });
      let step = 0;
      let emitReadOnlyProbe = false;
      const seenRequests: ModelRequest[] = [];
      const wrappedL4: typeof input.stores.l4 = {
        ...input.stores.l4,
        async start(startInput) {
          return {
            kind: "accepted",
            executionId: startInput.executionId,
            status: "completed",
            summary: "moved",
            revision: 1,
          };
        },
      };
      const handle = await createSessionRuntime({
        ...input,
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: {
              ...input.profiles.fast.context,
              budget: {
                ...input.profiles.fast.context.budget,
                maxInputTokens: 32_000,
              },
            },
          },
        },
        stores: { ...input.stores, l4: wrappedL4 },
        shortActionWaitMs: 500,
        contextState: {
          enabled: true,
          workspace: { store: workspaceStore },
          projection: { minProjectedChars: 100 },
        },
        model: {
          id: "fake",
          async generate(request) {
            seenRequests.push(request);
            step += 1;
            const targets = ["east", "west", "north", "south"] as const;
            if (step <= 4) {
              return {
                finishReason: "tool_calls",
                content: "",
                toolCalls: [
                  {
                    id: `tc_focus_${step}`,
                    name: "skill__execute",
                    arguments: {
                      skill: "grid.move_step",
                      inputs: { target: targets[step - 1] },
                      focusRef: "detour",
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            if (emitReadOnlyProbe) {
              emitReadOnlyProbe = false;
              return {
                finishReason: "tool_calls",
                content: "",
                toolCalls: [
                  {
                    id: `tc_probe_${step}`,
                    name: "skill__execute",
                    arguments: {
                      skill: "grid.status",
                      inputs: { target: "east" },
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return {
              finishReason: "stop",
              content: "done",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        const ws = await workspaceStore.create({
          sessionId: handle.sessionId,
          horizon: "stage",
          goal: "Advance active checklist item",
          checklist: ["Primary task", "Secondary task"],
        });
        await workspaceStore.update({
          sessionId: handle.sessionId,
          workspaceId: ws.workspaceId,
          expectedRevision: ws.revision,
          operationId: "op_activate_chk_1",
          checklistOps: [{ op: "activate", id: "chk_1" }],
        });
        await handle.runtime.run({
          trigger: { type: "user_input", content: "execute steps" },
        });
        for (let round = 0; round < 5 && step < 5; round += 1) {
          await handle.runtime.run({
            trigger: { type: "scheduled", reason: `next_check_${round}` },
          });
        }
        const firstSystemPrompt = seenRequests[0]?.messages[0]?.content ?? "";
        assert.match(
          firstSystemPrompt,
          /Base skills \(call by skillId[\s\S]*- grid\.move_step\(target:str\):/
        );
        const skillExecTool = seenRequests[0]?.tools.find(
          (t) => t.name === "skill__execute"
        );
        const props = skillExecTool?.parameters.properties as
          | Record<string, unknown>
          | undefined;
        assert.ok(props !== undefined && "focusRef" in props);
        const finalRequest = seenRequests.at(-1);
        const finalTail = finalRequest?.messages.at(-1)?.content ?? "";
        const finalRequestText =
          finalRequest?.messages.map((m) => m.content ?? "").join("\n") ?? "";
        assert.match(finalTail, /Active focus[\s\S]*Current focus item: \[>\] chk_1: Primary task/);
        assert.match(
          finalRequestText,
          /\[signal:session\.focus-alignment-facts\][\s\S]*0\/4 aligned[\s\S]*detour=4[\s\S]*No active workspace detour is declared/
        );

        // Declaring an active detour via workspace update suppresses false drift for focusRef:"detour".
        const latestWs = await workspaceStore.getActive(handle.sessionId);
        assert.ok(latestWs);
        const withDetour = await workspaceStore.update({
          sessionId: handle.sessionId,
          workspaceId: latestWs.workspaceId,
          expectedRevision: latestWs.revision,
          operationId: "op_set_detour",
          setDetour: { reason: "bounded daytime prep" },
        });
        const beforeDetourRuns = seenRequests.length;
        await handle.runtime.run({
          trigger: { type: "scheduled", reason: "while_detour_active" },
        });
        const detourTail =
          seenRequests[beforeDetourRuns]?.messages.at(-1)?.content ?? "";
        assert.doesNotMatch(detourTail, /\[signal:session\.focus-alignment-facts\]/);

        // Read-only probe without focusRef must not pollute omitted/unaligned counts.
        emitReadOnlyProbe = true;
        await handle.runtime.run({
          trigger: { type: "scheduled", reason: "probe_while_detour_active" },
        });

        // Clearing the detour restores drift reporting for unaligned detour requests, still with omitted=0.
        await workspaceStore.update({
          sessionId: handle.sessionId,
          workspaceId: withDetour.workspaceId,
          expectedRevision: withDetour.revision,
          operationId: "op_clear_detour",
          clearDetour: true,
        });
        const beforeClearRuns = seenRequests.length;
        await handle.runtime.run({
          trigger: { type: "scheduled", reason: "after_detour_cleared" },
        });
        const afterClearTail =
          seenRequests[beforeClearRuns]?.messages.at(-1)?.content ?? "";
        assert.match(
          afterClearTail,
          /\[signal:session\.focus-alignment-facts\][\s\S]*0\/4 aligned[\s\S]*detour=4[\s\S]*omitted=0/
        );
      } finally {
        await handle.close();
      }
    });
  });

  it("formatBaseSkillCatalog builds a stable, sorted, deduplicated, concise base-skill index with parameter signatures", () => {
    assert.equal(formatBaseSkillCatalog([]), "");
    const block = formatBaseSkillCatalog(
      [
        {
          skillId: "shield.guard",
          params: "state, hand?, maxDurationMs?",
          description: "Raise or lower a shield in off-hand. Extra details omitted.",
        },
        {
          skillId: "entity.engage",
          params: "entityId, tool?, maxSwings?",
          description:
            "Engage a target hostile entity in melee combat with bounded swings and optional safety limits and lots of extra text beyond ninety six characters.",
        },
        {
          skillId: "player.respawn",
          params: "",
          description: "Respawn after death.",
        },
        {
          skillId: "shield.guard",
          params: "ignored",
          description: "Duplicate ignored.",
        },
        {
          skillId: "  ",
          description: "Blank ignored.",
        },
      ],
      3
    );
    const lines = block.split("\n");
    assert.equal(lines.length, 4);
    assert.match(lines[0]!, /^Base skills \(call by skillId/);
    assert.ok(lines[1]!.startsWith("- entity.engage(entityId, tool?, maxSwings?): "));
    assert.ok(lines[1]!.endsWith("..."));
    assert.equal(lines[2], "- player.respawn(): Respawn after death.");
    assert.equal(
      lines[3],
      "- shield.guard(state, hand?, maxDurationMs?): Raise or lower a shield in off-hand."
    );
  });

  it("formats compact catalog parameters with bounded contract constraints", () => {
    const paramCases: ReadonlyArray<{
      readonly label: string;
      readonly schema: Parameters<typeof formatCompactInputParams>[0];
      readonly maxFields?: number;
      readonly expected: string | undefined;
    }> = [
      {
        label: "undefined schema returns undefined",
        schema: undefined,
        expected: undefined,
      },
      {
        label: "non-object schema returns undefined",
        schema: { type: "string" },
        expected: undefined,
      },
      {
        label: "empty object schema returns empty string",
        schema: { type: "object", fields: {} },
        expected: "",
      },
      {
        label: "orders required fields before optional fields with ? and concise type tags",
        schema: {
          type: "object",
          fields: {
            timeoutMs: { type: "number" },
            item: { type: "string" },
            slot: { type: "object", fields: {} },
            flags: { type: "array", items: { type: "string" } },
            sprint: { type: "boolean" },
            empty: { type: "null" },
          },
          optional: ["timeoutMs", "sprint", "empty"],
        },
        expected: "item:str, slot:obj, flags:arr[str], timeoutMs?:num, sprint?:bool, empty?:null",
      },
      {
        label: "shows integer and finite numeric constraints, including zero bounds",
        schema: {
          type: "object",
          fields: {
            count: { type: "number", integer: true },
            limit: { type: "number", integer: true, minimum: 1, maximum: 16 },
            offset: { type: "number", integer: true, minimum: 0, maximum: Infinity },
            fraction: { type: "number", minimum: -Infinity, maximum: 0 },
            duration: { type: "number", minimum: NaN, maximum: Infinity },
          },
        },
        expected: "count:int, limit:int[1..16], offset:int>=0, fraction:num<=0, duration:num",
      },
      {
        label: "shows short scalar enums in contract order after the type and bounds",
        schema: {
          type: "object",
          fields: {
            mode: { type: "string", enum: ["b", "a", "c", "d", "e", "f"] },
            level: { type: "number", integer: true, minimum: 1, maximum: 3, enum: [1, 3] },
            active: { type: "boolean", enum: [false] },
          },
        },
        expected: 'mode:str{"b"|"a"|"c"|"d"|"e"|"f"}, level:int[1..3]{1|3}, active:bool{false}',
      },
      {
        label: "renders up to twelve enum values and keeps the 180-character tag boundary with graceful overflow",
        schema: {
          type: "object",
          fields: {
            level: { type: "number", minimum: 1, maximum: 7, enum: [1, 2, 3, 4, 5, 6, 7] },
            long: { type: "string", enum: ["0".repeat(177)] },
            fits: { type: "string", enum: ["0".repeat(176)] },
            empty: { type: "string", enum: [] },
          },
        },
        expected: `level:num[1..7]{1|2|3|4|5|6|7}, long:str, fits:str{"${"0".repeat(176)}"}, empty:str`,
      },
      {
        label: "shows finite array limits and renders array item tags",
        schema: {
          type: "object",
          fields: {
            values: { type: "array", items: { type: "number" }, maxItems: 4 },
            empty: { type: "array", items: { type: "string" }, maxItems: 0 },
            unlimited: { type: "array", items: { type: "boolean" }, maxItems: Infinity },
          },
        },
        expected: "values:arr<=4[num], empty:arr<=0[str], unlimited:arr[bool]",
      },
      {
        label: "recursively renders nested objects two levels deep in required-first order",
        schema: {
          type: "object",
          fields: {
            options: {
              type: "object",
              fields: {
                n: { type: "number", integer: true },
                child: { type: "object", fields: { value: { type: "string" } } },
                tags: { type: "array", items: { type: "string" }, maxItems: 3 },
                rest: { type: "array", items: { type: "number" } },
              },
              optional: ["n"],
            },
          },
        },
        expected: "options:{child:{value:str},tags:arr<=3[str],rest:arr[num],n?:int}",
      },
      {
        label: "renders depth-2 nested objects with nested enum and primitive fields",
        schema: {
          type: "object",
          fields: {
            target: {
              type: "object",
              fields: {
                kind: { type: "string", enum: ["feet", "cell"] },
                position: {
                  type: "object",
                  fields: {
                    x: { type: "number" },
                    y: { type: "number" },
                    z: { type: "number" },
                  },
                },
                expectedBlock: { type: "string" },
              },
              optional: ["expectedBlock"],
            },
            tool: { type: "string" },
          },
          optional: ["tool"],
        },
        expected:
          'target:{kind:str{"feet"|"cell"},position:{x:num,y:num,z:num},expectedBlock?:str}, tool?:str',
      },
      {
        label: "renders arrays of enums and arrays of objects with compact item tags",
        schema: {
          type: "object",
          fields: {
            allowedModes: {
              type: "array",
              items: { type: "string", enum: ["a", "b", "c", "d"] },
              maxItems: 4,
            },
            materials: {
              type: "array",
              maxItems: 16,
              items: {
                type: "object",
                fields: {
                  name: { type: "string" },
                  count: { type: "number", integer: true },
                },
              },
            },
          },
          optional: ["allowedModes", "materials"],
        },
        expected:
          'allowedModes?:arr<=4[str{"a"|"b"|"c"|"d"}], materials?:arr<=16[{name:str,count:int}]',
      },
      {
        label: "renders complete short catalogs and marks oversized lists",
        schema: {
          type: "object",
          fields: {
            bearing: {
              type: "string",
              enum: ["N", "NE", "E", "SE", "S", "SW", "W", "NW"],
            },
            tier: {
              type: "number",
              integer: true,
              enum: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
            },
            mode: {
              type: "string",
              enum: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n"],
            },
          },
        },
        expected:
          'bearing:str{"N"|"NE"|"E"|"SE"|"S"|"SW"|"W"|"NW"}, tier:int{1|2|3|4|5|6|7|8|9|10|11|12}, mode:str{"a"|"b"|"c"|"d"|"e"|"f"|"g"|"h"|"i"|"j"|"k"|"l"|"m"|"n"}',
      },
      {
        label: "oversized top-level enums fall back to a bounded list with a count",
        schema: {
          type: "object",
          fields: { kind: { type: "number", enum: Array.from({ length: 65 }, (_, i) => i) } },
        },
        expected: "kind:num{0|1|2|3|4|5|6|7|8|9|10|11|+53}",
      },
      {
        label: "caps nesting at three levels and degrades deeper objects and arrays cleanly",
        schema: {
          type: "object",
          fields: {
            a: {
              type: "object",
              fields: {
                b: {
                  type: "object",
                  fields: {
                    c: {
                      type: "object",
                      fields: {
                        d: { type: "object", fields: { e: { type: "string" } } },
                        list: { type: "array", items: { type: "number" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        expected: "a:{b:{c:{d:obj,list:arr}}}",
      },
      {
        label: "omits array item tags when no item object field fits the per-array cap",
        schema: {
          type: "object",
          fields: {
            entries: {
              type: "array",
              maxItems: 8,
              items: {
                type: "object",
                fields: {
                  ["x".repeat(280)]: { type: "string" },
                },
              },
            },
          },
        },
        expected: "entries:arr<=8",
      },
      {
        label: "keeps the first twelve object fields and marks omitted fields with an ellipsis",
        schema: {
          type: "object",
          fields: {
            wide: {
              type: "object",
              fields: {
                a: { type: "null" },
                b: { type: "null" },
                c: { type: "null" },
                d: { type: "null" },
                e: { type: "null" },
                f: { type: "null" },
                g: { type: "null" },
                h: { type: "null" },
                i: { type: "null" },
                j: { type: "null" },
                k: { type: "null" },
                l: { type: "null" },
                m: { type: "null" },
                n: { type: "null" },
              },
              optional: ["n"],
            },
          },
        },
        expected: "wide:{a:null,b:null,c:null,d:null,e:null,f:null,g:null,h:null,i:null,j:null,k:null,l:null,...}",
      },
      {
        label: "truncates an object once the next field would exceed 260 characters",
        schema: {
          type: "object",
          fields: {
            bounded: {
              type: "object",
              fields: {
                first: { type: "string", enum: ["0123456789".repeat(14)] },
                second: { type: "string", enum: ["0123456789".repeat(14)] },
                third: { type: "string" },
              },
            },
          },
        },
        expected: `bounded:{first:str{"${"0123456789".repeat(14)}"},...}`,
      },
      {
        label: "falls back to :obj when no object field fits the summary budget",
        schema: {
          type: "object",
          fields: {
            big: {
              type: "object",
              fields: { ["x".repeat(260)]: { type: "string" } },
            },
          },
        },
        expected: "big:obj",
      },
      {
        label: "omits type suffix when a field schema has an unrecognized type",
        schema: {
          type: "object",
          fields: {
            raw: { type: "unknown" as unknown as "string" },
          },
        },
        expected: "raw",
      },
      {
        label: "truncates beyond maxFields with ellipsis",
        schema: {
          type: "object",
          fields: {
            a: { type: "string" },
            b: { type: "string" },
            c: { type: "string" },
            d: { type: "string" },
          },
          optional: ["c", "d"],
        },
        maxFields: 2,
        expected: "a:str, b:str, ...",
      },
      {
        label: "promotes optional field paired with boolean sibling via ', or <flag>=true' description",
        schema: {
          type: "object",
          fields: {
            target: {
              type: "object",
              fields: {
                kind: { type: "string" },
                a: { type: "string" },
                b: { type: "string" },
                c: { type: "string" },
                d: { type: "string" },
              },
            },
            item: { type: "string", description: "selection value, or emptyHand=true" },
            emptyHand: { type: "boolean" },
            slot: { type: "number", integer: true, minimum: 0, maximum: 45 },
          },
          optional: ["item", "emptyHand", "slot"],
        },
        expected:
          "target:{kind:str,a:str,b:str,c:str,d:str}, item:str|emptyHand=true, slot?:int[0..45]",
      },
      {
        label: "does not pair optional field when description only states mutual exclusion or default",
        schema: {
          type: "object",
          fields: {
            limit: {
              type: "number",
              integer: true,
              description: "default 8; mutually exclusive with unbounded=true",
            },
            unbounded: { type: "boolean" },
          },
          optional: ["limit", "unbounded"],
        },
        expected: "limit?:int, unbounded?:bool",
      },
      {
        label: "does not pair when referenced sibling is non-boolean, required, self, or missing",
        schema: {
          type: "object",
          fields: {
            reqFlag: { type: "boolean" },
            a: { type: "string", description: "value, or mode=true" },
            mode: { type: "string" },
            b: { type: "string", description: "value, or reqFlag=true" },
            c: { type: "string", description: "value, or missingFlag=true" },
            selfBool: { type: "boolean", description: "value, or selfBool=true" },
          },
          optional: ["a", "mode", "b", "c", "selfBool"],
        },
        expected: "reqFlag:bool, a?:str, mode?:str, b?:str, c?:str, selfBool?:bool",
      },
      {
        label: "omits optional disambiguation fields at top level and inside nested objects without spurious ellipsis",
        schema: {
          type: "object",
          fields: {
            item: { type: "string" },
            slot: {
              type: "number",
              integer: true,
              minimum: 0,
              maximum: 45,
              description: "omit unless disambiguating duplicate stacks by slot",
            },
            tool: {
              type: "object",
              fields: {
                item: { type: "string" },
                slot: {
                  type: "number",
                  integer: true,
                  minimum: 0,
                  maximum: 45,
                  description: "Optional disambiguation index when duplicate tools exist",
                },
              },
              optional: ["slot"],
            },
            count: { type: "number", integer: true, minimum: 1 },
          },
          optional: ["slot", "tool", "count"],
        },
        expected: "item:str, tool?:{item:str}, count?:int>=1",
      },
      {
        label: "preserves required fields even when description mentions disambiguation and skips omitted optional pair",
        schema: {
          type: "object",
          fields: {
            requiredSlot: {
              type: "number",
              integer: true,
              description: "omit unless disambiguating",
            },
            omittedPair: {
              type: "string",
              description: "omit unless disambiguating, or fallback=true",
            },
            fallback: { type: "boolean" },
            budget: {
              type: "object",
              fields: { maxSteps: { type: "number", integer: true } },
              optional: ["maxSteps"],
            },
          },
          optional: ["omittedPair", "fallback", "budget"],
        },
        maxFields: 3,
        expected: "requiredSlot:int, fallback?:bool, budget?:{maxSteps?:int}",
      },
      {
        label: "array of objects packs within array item cap instead of collapsing to bare arr<=N",
        schema: {
          type: "object",
          fields: {
            steps: {
              type: "array",
              maxItems: 48,
              items: {
                type: "object",
                fields: {
                  kind: { type: "string", enum: ["place", "mine", "use_item"] },
                  position: {
                    type: "object",
                    fields: { x: { type: "number", integer: true } },
                    optional: [],
                  },
                  positions: { type: "array", maxItems: 48, items: { type: "object", fields: {}, optional: [] } },
                  item: { type: "string" },
                  tool: { type: "object", fields: { item: { type: "string" } }, optional: [] },
                  extraA: { type: "string" },
                  extraB: { type: "string" },
                },
                optional: ["position", "positions", "item", "tool", "extraA", "extraB"],
              },
            },
            furnaceSteps: {
              type: "array",
              maxItems: 32,
              items: {
                type: "object",
                fields: {
                  kind: {
                    type: "string",
                    enum: ["inspect", "put_input", "put_fuel", "wait_output", "take_output", "take_input", "take_fuel"],
                  },
                  count: { type: "number", integer: true, minimum: 1, maximum: 4096 },
                },
                optional: ["count"],
              },
            },
          },
          optional: ["furnaceSteps"],
        },
        maxFields: 7,
        expected:
          'steps:arr<=48[{kind:str{"place"|"mine"|"use_item"},position?:{x:int},positions?:arr<=48,item?:str,tool?:{item:str},extraA?:str,extraB?:str}], furnaceSteps?:arr<=32[{kind:str{"inspect"|"put_input"|"put_fuel"|"wait_output"|"take_output"|"take_input"|"take_fuel"},count?:int[1..4096]}]',
      },
      {
        label: "renders requiredAnyOf groups and drops giant sentinel upper bounds",
        schema: {
          type: "object",
          fields: {
            fromEntityId: { type: "string" },
            fromPosition: { type: "object", fields: { x: { type: "number" }, y: { type: "number" }, z: { type: "number" } } },
            stateId: { type: "number", integer: true, minimum: 0, maximum: 9_007_199_254_740_991 },
            budgetMs: { type: "number", integer: true, minimum: 1, maximum: 10_000_000 },
          },
          optional: ["fromEntityId", "fromPosition", "stateId", "budgetMs"],
          requiredAnyOf: [["fromEntityId", "fromPosition"]],
        },
        expected:
          "fromEntityId?:str, fromPosition?:{x:num,y:num,z:num}, stateId?:int>=0, budgetMs?:int>=1; anyOf(fromEntityId|fromPosition)",
      },
    ];
    for (const entry of paramCases) {
      assert.equal(
        formatCompactInputParams(entry.schema, entry.maxFields),
        entry.expected,
        entry.label
      );
    }

    // Type-alias hoisting, [RO] badge, and Types: legend in formatBaseSkillCatalog
    const posSchema = {
      type: "object" as const,
      fields: {
        x: { type: "number" as const, integer: true },
        y: { type: "number" as const, integer: true },
        z: { type: "number" as const, integer: true },
      },
    };
    const slotSchema = {
      type: "object" as const,
      fields: {
        namespace: { type: "string" as const, enum: ["window", "player"] },
        slot: { type: "number" as const, integer: true, minimum: 0, maximum: 200 },
      },
    };
    const schemas: readonly NonNullable<Parameters<typeof formatCompactInputParams>[0]>[] = [
      { type: "object", fields: { at: posSchema, src: slotSchema } },
      { type: "object", fields: { to: posSchema, dst: slotSchema } },
      { type: "object", fields: { origin: posSchema, pick: slotSchema } },
    ];
    const collected = collectCompactTypeAliases(schemas);
    assert.ok(collected.definitions.some(([name, def]) => name === "Pos" && def === "{x:int,y:int,z:int}"));
    assert.ok(collected.definitions.some(([, def]) => def === '{namespace:str{"window"|"player"},slot:int[0..200]}'));
    const aliasedParams = formatCompactInputParams(schemas[0], undefined, collected.aliasByTag);
    assert.match(aliasedParams ?? "", /^at:Pos, src:T\d+$/);

    const catalogBlock = formatBaseSkillCatalog(
      [
        { skillId: "world.inspect", params: aliasedParams, description: "Read nearby blocks.", readOnly: true },
        { skillId: "block.place", params: aliasedParams, description: "Place one block." },
      ],
      undefined,
      collected.definitions,
    );
    assert.match(catalogBlock, /never pass direct tools/);
    assert.match(catalogBlock, /^Types: .*Pos=\{x:int,y:int,z:int\}/m);
    assert.match(catalogBlock, /^- \[RO\] world\.inspect\(at:Pos, src:T\d+\): Read nearby blocks\.$/m);
    assert.match(catalogBlock, /^- block\.place\(at:Pos, src:T\d+\): Place one block\.$/m);
  });

  it("suppresses dormant active blueprints from the volatile tail unless construction or stage references apply", async () => {
    await withRuntime(async (input) => {
      let now = 100_000;
      const cells = [{ x: 1, y: 0, z: 1, expect: "panel" }];
      const blueprints = createDirectorySpatialBlueprintStore(
        join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints"),
      );
      await blueprints.save({
        blueprintId: "old_farm",
        title: "Old farm",
        revision: 1,
        status: "in_progress",
        cells,
        ...buildBlueprintMetadata(cells),
        updatedAt: now,
      });
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(),
        clock: () => now,
      });
      let lastPrompt = "";
      const handle = await createSessionRuntime({
        ...input,
        module: withBlueprintModule(input.module),
        clock: () => now,
        lease: { ttlMs: 10 * 3_600_000 },
        contextState: { enabled: true, workspace: { store: workspaceStore } },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 64_000 } },
          },
        },
        model: {
          id: "dormant-bp-model",
          async generate(request) {
            lastPrompt = request.messages.filter((m) => m.role === "user").map((m) => m.content ?? "").join("\n");
            return { finishReason: "stop", content: "ok", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      try {
        const exploreStage = await workspaceStore.create({
          sessionId: handle.sessionId,
          horizon: "stage",
          goalKind: "exploration",
          summary: "Scout northern ridge",
        });

        const cases = [
          {
            label: "freshly updated blueprint stays visible on exploration stage",
            advanceMs: 5 * 60_000,
            updateStage: undefined,
            expectVisible: true,
          },
          {
            label: "dormant >30m blueprint is suppressed on unrelated exploration stage",
            advanceMs: 31 * 60_000,
            updateStage: undefined,
            expectVisible: false,
          },
          {
            label: "dormant blueprint reappears when active stage explicitly mentions its blueprintId",
            advanceMs: 0,
            updateStage: { summary: "Check old_farm layout before expanding" },
            expectVisible: true,
          },
          {
            label: "dormant blueprint reappears when active stage switches to construction goalKind",
            advanceMs: 0,
            updateStage: { summary: "Resume building", goalKind: "construction" as const },
            expectVisible: true,
          },
        ] as const;

        let stageRev = exploreStage.revision;
        for (const row of cases) {
          now += row.advanceMs;
          if (row.updateStage !== undefined) {
            const updated = await workspaceStore.update({
              sessionId: handle.sessionId,
              workspaceId: exploreStage.workspaceId,
              expectedRevision: stageRev,
              operationId: `upd-${stageRev}`,
              ...row.updateStage,
            });
            stageRev = updated.revision;
          }
          const res = await handle.runtime.run({ trigger: { type: "user_input", content: row.label } });
          assert.equal(res.status, "completed", `${row.label}: ${res.endReason}`);
          assert.equal(
            lastPrompt.includes("[signal:blueprint:active]") && lastPrompt.includes("old_farm"),
            row.expectVisible,
            row.label,
          );
        }
      } finally {
        await handle.close();
      }
    });
  });

  it("invalidates cached blueprint patrol on completed mutating executions without bypassing throttle on read-only probes", async (t) => {
    for (const [label, status, heading] of [
      ["completed plot", "completed", "Observed completed blueprint plot state:"],
      ["planned plot", "planned", "Observed blueprint plot state:"],
      ["legacy plot", undefined, "Observed blueprint plot state:"],
    ] as const) await t.test(label, () => withRuntime(async (input) => {
      const base = GRIDWORLD_BASE_SKILLS[0];
      const baseDef = gridworldBaseDefinitionFor(base.skillId);
      const skillRefs = new Map<string, SkillRef>();
      for (const skillId of ["world.inspect_box", "block.place"]) {
        const { ref } = await input.stores.registry.registerBase(
          {
            definition: { ...baseDef, skillId },
            providerRegistrationRevision: "r1",
            contract: baseDef.execution.contract,
            implementation: {
              bindingKey: base.bindingKey,
              implementationId: base.implementationId,
              implementationVersion: base.implementationVersion,
            },
            mutationId: `patrol-${skillId}`,
            expectedRevision: 0,
          },
          {
            actorId: "installer",
            source: "test",
            providerId: "gridworld-package",
            permissions: ["registry.read", "registry.base.register"],
            readableNamespaces: ["gridworld"],
          }
        );
        skillRefs.set(skillId, ref);
      }

      const plotCells = [
        { x: 0, y: 0, z: 0, expect: "bed" },
        { x: 1, y: 0, z: 0, expect: "bed" },
        { x: 2, y: 0, z: 0, expect: "bed" },
        { x: 3, y: 0, z: 0, expect: "bed" },
      ];
      const plotBlueprint = {
        blueprintId: "farm_plot",
        title: "Farm plot",
        status,
        revision: 1,
        updatedAt: 1_000,
        spaceId: "space-a",
        cells: plotCells,
        ...buildBlueprintMetadata(plotCells),
      };
      const blueprintDir = join(input.stores.dataDir, "profiles", input.profileId, "cognitive", input.partition, "blueprints");
      await createDirectorySpatialBlueprintStore(blueprintDir).save(plotBlueprint);

      let planted = false;
      let patrolReads = 0;
      let now = 10_000;
      let nextCall: { readonly ref: SkillRef; readonly callId: string } | undefined;
      const seenPrompts: string[] = [];
      const seenLastUserMessages: string[] = [];

      const host: GameAdapterHost = Object.create(input.host);
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        dimension: "space-a",
        stateSnapshot: { selfSubject: { kind: "entity", id: "agent" }, fields: { position: "gridworld:position" } },
      });
      host.observeSpatialRegion = async () => {
        patrolReads += 1;
        return plotCells.flatMap(({ x, y, z, expect }) => [
          { x, y, z, status: "observed" as const, actual: expect, empty: false },
          {
            x, y: y + 1, z, status: "observed" as const,
            actual: planted ? "grain" : "empty",
            empty: !planted,
            ...(planted ? { properties: { stage: 1 } } : {}),
          },
        ]);
      };
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      host.subscribeObservations = (listener) => { receive = listener; return () => { receive = undefined; }; };

      const handle = await createSessionRuntime({
        ...input,
        clock: () => now,
        host,
        leaseManager: createLeaseManager(host),
        module: {
          ...input.module,
          blueprintDesign: {
            domainId: "test.geometry",
            representation: "voxel-3d",
            designPrompt: "Beds support crops.",
            cultivationRules: {
              substrateLabels: ["bed"],
              crops: [{ crop: "grain", property: "stage", matureValue: 3, plantWith: "kernel" }],
            },
          },
        },
        stores: {
          ...input.stores,
          l4: {
            ...input.stores.l4,
            async start({ executionId }) {
              return {
                kind: "accepted",
                executionId,
                revision: 1,
                status: "completed",
                summary: `${executionId} done`,
              };
            },
          },
        },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: { ...input.profiles.fast.context, budget: { ...input.profiles.fast.context.budget, maxInputTokens: 64_000 } },
          },
        },
        model: {
          id: "patrol-invalidation-model",
          async generate(request) {
            const userMessages = request.messages.filter((m) => m.role === "user").map((m) => m.content ?? "");
            seenPrompts.push(userMessages.join("\n"));
            seenLastUserMessages.push(userMessages.at(-1) ?? "");
            if (nextCall !== undefined) {
              const call = nextCall;
              nextCall = undefined;
              return {
                finishReason: "tool_calls",
                content: "",
                toolCalls: [{ id: call.callId, name: "skill__execute", arguments: { skill: call.ref, inputs: { target: "east" } } }],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return { finishReason: "stop", content: "ok", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      const events = new EventEmitter();
      const stopObs = handle.observer.subscribe(({ kind }) => { if (kind === "observation_ingested") events.emit("position"); });
      try {
        const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld", gameId: "gridworld" };
        const seenPos = once(events, "position", { signal: AbortSignal.timeout(2_000) });
        assert.ok(receive);
        receive({ world, observations: [{
          observationId: "farm-pos", kind: "assertion", world, origin: "observed", observedAt: now, recordedAt: now,
          source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now }, evidenceRefs: [],
          subject: { worldId: WORLD.worldId, kind: "entity", entityId: "agent" }, property: { namespace: "gridworld", name: "position" },
          value: { type: "json", schemaId: "position-v1", value: { x: 0, y: 1, z: 0 } },
        }] });
        await seenPos;

        // Seed initial patrol (bare 4).
        const deadline = AbortSignal.timeout(3_000);
        do {
          await handle.runtime.run({ trigger: { type: "user_input", content: "initial" } });
          if ((seenPrompts.at(-1) ?? "").includes("[signal:blueprint:cultivation]")) break;
          await delay(10);
        } while (!deadline.aborted);
        assert.equal(patrolReads, 1);
        assert.match(seenPrompts.at(-1) ?? "", /\[signal:blueprint:cultivation\][\s\S]*bare 4/);
        const plotState = seenPrompts.at(-1)?.match(/\[signal:blueprint:cultivation\][^\n]*\n([^\n]+)/)?.[1];
        assert.ok(plotState?.startsWith(`${heading} farm_plot "Farm plot": tilled 4/4, bare 4`), plotState);

        // A completed read-only probe within 15s must NOT invalidate the patrol throttle.
        planted = true;
        now += 1_000;
        nextCall = { ref: skillRefs.get("world.inspect_box")!, callId: "call-ro" };
        await handle.runtime.run({ trigger: { type: "user_input", content: "probe" } });
        assert.equal(patrolReads, 1, "read-only probe preserves 15s patrol throttle");

        // A completed mutating skill invalidates patrol and immediately clears stale bare 4 within 15s.
        now += 1_000;
        nextCall = { ref: skillRefs.get("block.place")!, callId: "call-mut" };
        await handle.runtime.run({ trigger: { type: "user_input", content: "plant" } });
        assert.equal(patrolReads, 2, "mutating skill triggers immediate patrol refresh");
        assert.match(
          seenLastUserMessages.at(-1) ?? "",
          /\[signal:blueprint:cultivation\] \(cleared/,
          "Step 2 runtime delta explicitly clears stale blueprint:cultivation signal"
        );
        assert.doesNotMatch(
          seenLastUserMessages.at(-1) ?? "",
          /bare 4/,
          "Step 2 runtime delta no longer reports stale bare 4"
        );
      } finally {
        stopObs();
        await handle.close();
      }
    }));
  });

  it("reconciles orphaned running executions during restoreSession without TDZ ReferenceError", async () => {
    for (const scenario of [
      {
        label: "L4 reports unknown after process restart",
        recoveredStatus: "unknown" as const,
        expectedKnowledge: "unknown" as const,
        expectedOpenCount: 1,
      },
      {
        label: "L4 reports completed across process restart",
        recoveredStatus: "completed" as const,
        expectedKnowledge: "known" as const,
        expectedOpenCount: 0,
      },
    ]) {
      await withRuntime(async (input) => {
        const moveRef = await registerMoveStep(input.stores);
        let startedExecutionId: string | undefined;
        let firstCall = true;
        const first = await createSessionRuntime({
          ...input,
          stores: {
            ...input.stores,
            l4: {
              ...input.stores.l4,
              async start({ executionId }) {
                startedExecutionId = executionId;
                return {
                  kind: "accepted",
                  executionId,
                  revision: 1,
                  status: "running",
                  summary: `${executionId} running`,
                };
              },
              async getStatus(executionId) {
                return {
                  executionId,
                  status: "running",
                  summary: `${executionId} running`,
                  updatedAt: 1_500,
                  resultRefs: [],
                  completeness: "partial",
                };
              },
            },
          },
          model: {
            id: "orphan-start-model",
            async generate(request) {
              if (firstCall) {
                firstCall = false;
                return {
                  finishReason: "tool_calls",
                  content: "",
                  toolCalls: [{
                    id: "call-orphan-start",
                    name: "skill__execute",
                    arguments: { skill: moveRef, inputs: { target: "east" } },
                  }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              return { finishReason: "stop", content: "waiting", metadata: { providerId: "fake", model: request.model } };
            },
          },
        });
        const sessionId = first.sessionId;
        try {
          await first.runtime.run({ trigger: { type: "user_input", content: "move east" } });
          assert.ok(startedExecutionId, scenario.label);
        } finally {
          await first.close();
        }

        // Simulate a fresh process restoring the session while the persisted P6 journal still says "running".
        const restored = await createSessionRuntime({
          ...input,
          session: { sessionId },
          stores: {
            ...input.stores,
            l4: {
              ...input.stores.l4,
              async getStatus(executionId) {
                return {
                  executionId,
                  status: scenario.recoveredStatus,
                  summary: `${executionId} ${scenario.recoveredStatus}`,
                  updatedAt: 2_000,
                  resultRefs: [],
                  completeness: scenario.recoveredStatus === "unknown" ? "unknown" : "complete",
                  ...(scenario.recoveredStatus === "unknown"
                    ? { error: { code: "runtime_interrupted", message: "execution is not active in this runtime instance" } }
                    : {}),
                };
              },
            },
          },
        });
        try {
          const issues = restored.restore?.issues ?? [];
          assert.deepEqual(
            issues.filter((issue) => issue.includes("status_query_failed") || issue.includes("Cannot access")),
            [],
            `${scenario.label}: restore issues=${JSON.stringify(issues)}`
          );
          const sessionStatus = await restored.runtime.getSessionStatus(sessionId);
          assert.deepEqual(sessionStatus.runningExecutionIds, [], scenario.label);
          assert.equal(sessionStatus.openExecutionIds.length, scenario.expectedOpenCount, scenario.label);
          const record = await input.stores.journal.get(startedExecutionId!);
          assert.ok(record, scenario.label);
          assert.equal(record.knowledge, scenario.expectedKnowledge, scenario.label);
        } finally {
          await restored.close();
        }
      });
    }
  });

  it("includes compact subgrade substitute summary in ludens.blueprint_design.completed and active blueprint tail when subgrade cells exist", async () => {
    await withRuntime(async (input) => {
      const events = new EventEmitter();
      const release = once(events, "release");
      let seenContext = "";
      const base = panelDesignSession(input);
      let calls = 0;
      const handle = await createSessionRuntime({
        ...base,
        module: {
          ...input.module,
          blueprintDesign: {
            domainId: "test.geometry",
            representation: "voxel-3d",
            designPrompt: "Design subgrade backfill.",
            subgradeMaterialGroup: { members: ["soil", "cobble", "gravel"], placeWith: "soil" },
          },
        },
        model: {
          id: "fake",
          async generate(request, signal) {
            calls += 1;
            if (calls === 1) return base.model.generate(request, signal);
            seenContext = request.messages.map(({ content }) => content ?? "").join("\n");
            return { finishReason: "stop", content: "Noted.", metadata: { providerId: "fake", model: request.model } };
          },
        },
        blueprintModel: {
          id: "designer",
          async generate(request) {
            await release;
            return {
              finishReason: "stop",
              content: JSON.stringify({
                title: "Subgrade patch",
                cells: [{ x: 0, y: 0, z: 0, expect: "soil", role: "subgrade", phaseId: "fill" }],
                route: { phases: [{ phaseId: "fill", title: "Fill" }] },
              }),
              metadata: { providerId: "designer", model: request.model },
            };
          },
        },
      });
      const unsubscribe = handle.observer.subscribe((event) => {
        if (event.kind === "wakeup_run_finished") events.emit("woke");
      });
      try {
        const run = await handle.runtime.run({ trigger: { type: "user_input", content: "Design a subgrade patch." } });
        assert.equal(run.status, "completed", run.endReason);
        const wakeup = once(events, "woke", { signal: AbortSignal.timeout(5_000) });
        events.emit("release");
        await wakeup;
        const transcript = await input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
        const notice = transcript.find(({ message }) => message.metadata?.source === "event")?.message;
        assert.ok(notice?.content, "expected blueprint_design.completed event");
        assert.match(notice.content, /subgrade=1 \(soil\/cobble\/gravel\)/);
        assert.match(seenContext, /subgrade \(1 cells\) accepts: soil\/cobble\/gravel/);
      } finally {
        events.emit("release");
        unsubscribe();
        await handle.close();
      }
    });
  });

  it("omits apron_batch suggestion when only anchor apron reports are present", async () => {
    await withRuntime(async (input) => {
      let now = 5_000;
      let context = "";
      let receive: ((batch: WorldObservationBatch) => void) | undefined;
      const host: GameAdapterHost = Object.create(input.host);
      host.readEnvironmentIdentity = async () => ({
        ...(await input.host.readEnvironmentIdentity()),
        dimension: "upper",
        stateSnapshot: {
          selfSubject: { kind: "entity", id: "agent" },
          fields: { position: "gridworld:position", dimension: "gridworld:dimension" },
        },
      });
      host.subscribeObservations = (listener) => {
        receive = listener;
        return () => { receive = undefined; };
      };
      const observed = (x: number, y: number, z: number, actual: string) =>
        ({ x, y, z, status: "observed" as const, actual, empty: actual === "empty" });
      host.observeSpatialRegion = async () => Array.from({ length: 9 }, (_, i) => 96 + i).flatMap((x) =>
        Array.from({ length: 8 }, (_, i) => -272 + i).flatMap((z) => {
          const floor = x >= 102 && x <= 103 && z >= -268 && z <= -267 ? 65 : 69;
          return [observed(x, floor, z, "soil"), observed(x, floor + 1, z, "empty")];
        })
      );
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(),
        clock: () => now,
      });
      const agenda = createAgendaStore({ clock: () => now });
      const handle = await createSessionRuntime({
        ...input,
        module: withBlueprintModule(input.module),
        host,
        leaseManager: createLeaseManager(host),
        clock: () => now,
        lease: { ttlMs: 600_000 },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: {
              ...input.profiles.fast.context,
              budget: { ...input.profiles.fast.context.budget, maxInputTokens: 40_000 },
            },
          },
        },
        contextState: { enabled: true, workspace: { store: workspaceStore }, agenda: { store: agenda } },
        model: {
          id: "fake",
          async generate(request) {
            context = request.messages.filter(({ role }) => role === "user")
              .map(({ content }) => content ?? "").join("\n");
            return { finishReason: "stop", content: "Observed.", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      const feed = new EventEmitter();
      const unsubscribe = handle.observer.subscribe((event) => {
        if (event.kind === "observation_ingested") feed.emit("ingested", event);
      });
      try {
        const workspace = await workspaceStore.create({
          sessionId: handle.sessionId,
          horizon: "project",
          select: false,
          goal: "Survey anchor",
          anchors: [{ label: "Portal rim", location: "(100, 70, -268)" }],
        });
        const anchorId = `anchor:${workspace.anchors![0]!.id}`;
        const ingested = once(feed, "ingested", { signal: AbortSignal.timeout(5_000) });
        const address = { worldId: WORLD.worldId, generation: WORLD.generation };
        const world = { ...address, adapterId: "gridworld", gameId: "gridworld" };
        receive!({
          world,
          observations: [{
            observationId: "anchor-pos-1", kind: "assertion", world, origin: "observed",
            observedAt: now, recordedAt: now,
            source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now },
            evidenceRefs: [],
            subject: { ...address, kind: "entity", entityId: "agent" },
            property: { namespace: "gridworld", name: "position" },
            value: { type: "string", value: "(100, 70, -268)" },
          }],
        });
        await ingested;
        const firstRun = await handle.runtime.run({ trigger: { type: "user_input", content: "Check anchor." } });
        assert.equal(firstRun.status, "completed", firstRun.endReason);
        now += 15_000;
        const apronSignal = /\[signal:blueprint:apron_terrain\][^\n]*\n([^\n]+)/;
        const deadline = AbortSignal.timeout(2_000);
        while (!apronSignal.test(context) && !deadline.aborted) {
          const run = await handle.runtime.run({ trigger: { type: "user_input", content: "Check anchor." } });
          assert.equal(run.status, "completed", run.endReason);
          if (!apronSignal.test(context)) await delay(10);
        }
        const apronSummary = context.match(apronSignal)?.[1] ?? "";
        assert.ok(apronSummary.includes(anchorId), `apronSummary=${apronSummary}`);
        assert.doesNotMatch(apronSummary, /apron_batch/);
        const perimeterLine = context.split("\n").find((line) => line.startsWith("Facility perimeter terrain fact:")) ?? "";
        assert.ok(perimeterLine.includes(anchorId), `perimeterLine=${perimeterLine}`);
        assert.doesNotMatch(perimeterLine, /apron_batch/);
      } finally {
        unsubscribe();
        await handle.close();
      }
    });
  });

  it("sequenceStepSignature derives stable argument-independent signatures and ignores ludens.sequence root for readOnlyOnly", async () => {
    const makeRef = (skillId: string, namespace = "gridworld"): SkillRef => ({
      namespace,
      skillId,
      version: "1.0.0",
      contentHash: `sha256:${skillId}`,
    });
    const makeSequenceDescription = (
      planId: string,
      irRoot: unknown,
      extraNodes: readonly SkillRef[] = []
    ) => ({
      root: { namespace: "ludens.sequence", skillId: planId, version: "1", contentHash: `sha256:${planId}` },
      nodes: [
        ...(irRoot === null
          ? []
          : [
              {
                ref: { namespace: "ludens.sequence", skillId: planId, version: "1", contentHash: `sha256:${planId}` },
                kind: "derived" as const,
                derived: { ir: { format: "ludens.skill-ir", schemaVersion: 1, root: irRoot, outputs: {} } },
              },
            ]),
        ...extraNodes.map((ref) => ({ ref, kind: "base" as const })),
      ],
    });

    const cases = [
      {
        label: "non-sequence root returns raw skillId",
        description: { root: makeRef("block.mine"), nodes: [] },
        expected: "block.mine",
      },
      {
        label: "2-step sequence collapses different plan hashes into identical signature",
        description: makeSequenceDescription("seq-aaaa", {
          type: "sequence",
          steps: [
            { type: "call", callId: "s1", target: makeRef("item.hold"), inputs: {} },
            { type: "call", callId: "s2", target: makeRef("world.inspect_box"), inputs: {} },
          ],
        }),
        expected: "seq(item.hold+world.inspect_box)",
      },
      {
        label: "5-step sequence caps at 4 steps with +1 suffix",
        description: makeSequenceDescription("seq-bbbb", {
          type: "sequence",
          steps: ["a", "b", "c", "d", "e"].map((id, i) => ({
            type: "call",
            callId: `s${i}`,
            target: makeRef(id),
            inputs: {},
          })),
        }),
        expected: "seq(a+b+c+d,+1)",
      },
      {
        label: "nested if/foreach/repeat IR walks call targets",
        description: makeSequenceDescription("seq-nested", {
          type: "if",
          condition: { op: "exists", value: { type: "literal", value: true } },
          then: { type: "repeat", maxIterations: 2, body: { type: "call", callId: "r", target: makeRef("step.one"), inputs: {} } },
          else: { type: "foreach", over: { type: "array", items: [] }, itemAs: "x", maxItems: 1, body: { type: "call", callId: "f", target: makeRef("step.two"), inputs: {} } },
          unknown: { type: "call", callId: "u", target: makeRef("step.three"), inputs: {} },
        }),
        expected: "seq(step.one+step.two+step.three)",
      },
      {
        label: "sequence without derived IR falls back to non-sequence nodes",
        description: makeSequenceDescription("seq-nodes-fallback", null, [makeRef("item.find_item"), makeRef("world.inspect_box")]),
        expected: "seq(item.find_item+world.inspect_box)",
      },
      {
        label: "sequence with no step nodes falls back to root skillId",
        description: makeSequenceDescription("seq-empty-fallback", null, []),
        expected: "seq-empty-fallback",
      },
    ];
    for (const tc of cases) {
      assert.equal(sequenceStepSignature(tc.description as never), tc.expected, tc.label);
    }

    await withRuntime(async (input) => {
      const moveSkill = await registerMoveStep(input.stores);
      const base = GRIDWORLD_BASE_SKILLS[0];
      const baseDef = gridworldBaseDefinitionFor(base.skillId);
      const register = async (skillId: string) =>
        (
          await input.stores.registry.registerBase(
            {
              definition: { ...baseDef, skillId },
              providerRegistrationRevision: "r1",
              contract: baseDef.execution.contract,
              implementation: {
                bindingKey: base.bindingKey,
                implementationId: base.implementationId,
                implementationVersion: base.implementationVersion,
              },
              mutationId: `m-${skillId}-seq-test`,
              expectedRevision: 0,
            },
            {
              actorId: "installer",
              source: "test",
              providerId: "gridworld-package",
              permissions: ["registry.read", "registry.base.register"],
              readableNamespaces: ["gridworld"],
            }
          )
        ).ref;
      const findItemSkill = await register("item.find_item");
      const inspectBoxSkill = await register("world.inspect_box");

      const outcomes: Array<{ skillId: string; status: string }> = [];
      const drainedModes: Array<string | undefined> = [];
      let callCount = 0;
      const handle = await createSessionRuntime({
        ...input,
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            maxModelCalls: 8,
            context: {
              ...input.profiles.fast.context,
              budget: { ...input.profiles.fast.context.budget, maxInputTokens: 64_000 },
            },
          },
          deliberate: { ...input.profiles.deliberate, maxModelCalls: 8 },
        },
        shortActionWaitMs: 500,
        stores: {
          ...input.stores,
          l4: {
            ...input.stores.l4,
            async start(request) {
              return {
                kind: "accepted",
                executionId: request.executionId,
                status: "completed",
                summary: "step sequence completed",
                revision: 1,
              };
            },
          },
        },
        drainWakeupSignals: (mode) => {
          drainedModes.push(mode);
          return [];
        },
        onExecutionOutcome: (outcome) => outcomes.push({ skillId: outcome.skillId, status: outcome.status }),
        model: {
          id: "fake",
          async generate(request) {
            callCount += 1;
            if (callCount === 1) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "seq-mut-1",
                    name: "skill__sequence",
                    arguments: {
                      steps: [
                        { id: "s1", skill: moveSkill, inputs: { target: "north" } },
                        { id: "s2", skill: inspectBoxSkill, inputs: { target: "north" } },
                      ],
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            if (callCount === 2) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "seq-mut-2",
                    name: "skill__sequence",
                    arguments: {
                      steps: [
                        { id: "s1", skill: moveSkill, inputs: { target: "south" } },
                        { id: "s2", skill: inspectBoxSkill, inputs: { target: "south" } },
                      ],
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            if (callCount === 3) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "seq-ro-1",
                    name: "skill__sequence",
                    arguments: {
                      steps: [
                        { id: "s1", skill: findItemSkill, inputs: { target: "east" } },
                        { id: "s2", skill: inspectBoxSkill, inputs: { target: "east" } },
                      ],
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: request.model } };
          },
        },
      });
      try {
        await handle.runtime.run({ trigger: { type: "user_input", content: "run sequences" } });
        assert.deepEqual(
          outcomes.map((o) => o.skillId),
          [
            "seq(grid.move_step+world.inspect_box)",
            "seq(grid.move_step+world.inspect_box)",
            "seq(item.find_item+world.inspect_box)",
          ],
          "repeated sequences with different inputs collapse under one step signature"
        );

        // Verify P5 wakeup signal drain forwards the resolved reasoningMode (fast vs deliberate).
        const wakeupEvents = new EventEmitter();
        const stopWakeupSub = handle.observer.subscribe((event) => {
          if (event.kind === "wakeup_run_finished") wakeupEvents.emit("done");
        });
        try {
          const fastDone = once(wakeupEvents, "done", { signal: AbortSignal.timeout(5_000) });
          await handle.runtime.publishEvent({
            signal: {
              id: "evt-seq-fast-mode",
              sessionId: handle.sessionId,
              gameId: "gridworld",
              source: "gridworld-events",
              category: "world",
              type: "world.tick",
              urgency: "high",
              handlingHint: "fast_wakeup",
              summary: "fast wakeup",
              timestamp: 2_000,
              payload: {},
            },
          });
          await fastDone;
          assert.equal(drainedModes.at(-1), "fast");

          await handle.runtime.setNextRunMode(handle.sessionId, "deliberate", "test");
          const deliberateDone = once(wakeupEvents, "done", { signal: AbortSignal.timeout(5_000) });
          await handle.runtime.publishEvent({
            signal: {
              id: "evt-seq-delib-mode",
              sessionId: handle.sessionId,
              gameId: "gridworld",
              source: "gridworld-events",
              category: "world",
              type: "world.tick",
              urgency: "high",
              handlingHint: "fast_wakeup",
              summary: "deliberate wakeup",
              timestamp: 3_000,
              payload: {},
            },
          });
          await deliberateDone;
          assert.equal(drainedModes.at(-1), "deliberate");
        } finally {
          stopWakeupSub();
        }
      } finally {
        await handle.close();
      }
    });
  });

  it("omits spatial blueprint tools, packages, guides, progress state, and storage when the adapter omits blueprintDesign", async () => {
    await withRuntime(async (input) => {
      let seenTools: string[] = [];
      let allText = "";
      let regionReads = 0;
      input.host.observeSpatialRegion = async () => {
        regionReads += 1;
        return [];
      };
      const handle = await createSessionRuntime({
        ...input,
        prompts: createCompositionPrompts("Archon", { blueprintsEnabled: false }),
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: {
              ...input.profiles.fast.context,
              budget: { ...input.profiles.fast.context.budget, maxInputTokens: 40_000 },
            },
          },
        },
        model: {
          id: "non-blueprint-model",
          async generate(request) {
            seenTools = (request.tools ?? []).map((tool) => tool.name);
            allText = request.messages.map((message) => message.content ?? "").join("\n");
            return {
              finishReason: "stop",
              content: "Surveyed empire status.",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        assert.equal(handle.readBlueprintProgressState, undefined);
        const result = await handle.runtime.run({
          trigger: { type: "user_input", content: "Check empire overview." },
        });
        assert.equal(result.status, "completed");
        assert.equal(seenTools.includes("blueprint__design"), false);
        assert.equal(seenTools.includes("blueprint__plan"), false);
        assert.doesNotMatch(allText, /spatial-blueprint|blueprint__design|blueprint__plan/);
        assert.equal(regionReads, 0, "non-blueprint adapter must never trigger blueprint patrol reads");
      } finally {
        await handle.close();
      }
    });
  });
});

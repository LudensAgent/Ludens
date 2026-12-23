import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createCognitionLayer,
  createFileSpatialBlueprintStore,
  type CognitionLayer,
  type CognitionOptions,
} from "@ludensagent/composition/cognition";
import { createDirectorySpatialBlueprintStore } from "@ludensagent/composition/blueprint-directory-store";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import {
  createGridworldAdapterModule,
  GRIDWORLD_EVENT_SOURCE_ID,
  GRIDWORLD_SPATIAL_FRAME,
  GRIDWORLD_SPATIAL_SPACE,
} from "@ludensagent/gridworld-adapter";
import {
  buildBlueprintMetadata,
  createResourceService,
  createResourceTools,
  createToolHandleStore,
  DEFAULT_RESOURCE_QUERY_LIMITS,
  type CognitiveAnalysisResult,
  type L3SpatialEnvironmentIdentity,
  type SpatialBlueprintRecord,
  type SpatialCellCoord,
} from "@ludensagent/core/extensions";
import type { ModelRequest } from "@ludensagent/core/protocol";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";
import {
  createInMemoryCognitiveAssetStore, createJsonFileCognitiveAssetStorage, createProject,
  type CognitiveAssetSnapshot, type EconomicDomainResults, type ObservedExpenditureBaseline,
} from "@ludensagent/cognitive-resources/cognition";
import { SPATIAL_DEFAULT_LIMITS, type SpatialFactsPort } from "@ludensagent/cognitive-resources/spatial";
import type { WorldObservationInput } from "@ludensagent/cognitive-resources/world";

const WORLD = { worldKey: "world-1", worldId: "world-1", generation: "gen-1" };

function environment(): L3SpatialEnvironmentIdentity {
  return {
    packageId: "ludens.gridworld",
    adapterId: "gridworld",
    gameId: "gridworld",
    worldKey: WORLD.worldKey,
    worldId: WORLD.worldId,
    generation: WORLD.generation,
    environmentBindingId: deriveEnvironmentBindingId({
      packageId: "ludens.gridworld",
      adapterId: "gridworld",
      gameId: "gridworld",
      world: WORLD,
    }),
    sourceId: GRIDWORLD_EVENT_SOURCE_ID,
    sourceEpoch: "epoch-gridworld-1",
  };
}

async function withCognition(
  run: (
    layer: CognitionLayer,
    stores: Awaited<ReturnType<typeof createDeploymentStores>>,
    openLayer: () => Promise<CognitionLayer>,
  ) => Promise<void>,
  options: Pick<CognitionOptions,
    "blueprintsEnabled" | "blueprintDesigner" | "cognitiveStates" | "selfSubject" | "readActiveWorkspaceNeeds" | "readObservedExpenditureBaseline" |
    "offlineSince" | "worldFreshnessPolicy" | "maxLiveWorldPages" | "readObjectSnapshot" | "clock"
  > & {
    observeSpatialRegion?: CognitionOptions["host"]["observeSpatialRegion"];
    useSpatialMemory?: boolean;
    bootSpaceId?: string;
    initialBlueprints?: readonly SpatialBlueprintRecord[];
    initialAssets?: CognitiveAssetSnapshot;
    resolveSpaceId?: NonNullable<CognitionOptions["spatial"]>["resolveSpaceId"];
  } = {},
): Promise<void> {
  const { observeSpatialRegion, useSpatialMemory = true, bootSpaceId, initialBlueprints = [], initialAssets, resolveSpaceId, ...cognitionOptions } = options;
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-"));
  const stores = await createDeploymentStores({ dataDir });
  const module = createGridworldAdapterModule();
  const host = await module.createHost({
    connection: { seed: 0, tokenCount: 1 },
    dataDir: join(dataDir, "adapter"),
    worldIdentity: WORLD,
    baseImplementations: { entries: [] },
  });
  if (observeSpatialRegion !== undefined) host.observeSpatialRegion = observeSpatialRegion;
  try {
    if (initialAssets !== undefined) createJsonFileCognitiveAssetStorage({
      path: join(dataDir, "profiles", "profile-1", "cognitive", "shared", "assets.json"), providerId: initialAssets.providerId,
    }).save(initialAssets, { expectedGeneration: 0 });
    if (initialBlueprints.length > 0) {
      const blueprintStore = createDirectorySpatialBlueprintStore(join(dataDir, "profiles", "profile-1", "cognitive", "shared", "blueprints"));
      for (const record of initialBlueprints) await blueprintStore.save(record);
    }
    const openLayer = () => createCognitionLayer({
      dataDir,
      profileId: "profile-1",
      partition: "shared",
      stores,
      host,
      scope: { type: "agent", agentId: "agent-1" },
      memoryScope: { kind: "shared", profileId: "profile-1" },
      world: WORLD,
      environment: { ...environment(), ...(bootSpaceId === undefined ? {} : { dimension: bootSpaceId }) },
      knowledgeDomains: ["gridworld.mechanics", "other.domain"],
      ...(useSpatialMemory ? {
        spatial: {
          space: GRIDWORLD_SPATIAL_SPACE,
          target: {
            kind: "metric-window",
            bounds: {
              kind: "bounds-3d",
              frameRef: GRIDWORLD_SPATIAL_FRAME,
              min: [0, 0, 0],
              max: [7, 0, 7],
            },
          },
          sourceProviderId: "gridworld.spatial",
          ...(resolveSpaceId === undefined ? {} : { resolveSpaceId }),
        },
      } : resolveSpaceId === undefined ? {} : { resolveSpaceId }),
      cognitiveStates: new Map<string, unknown>([
        ["economics", { snapshots: [] }],
        ["environment", { facilityId: "facility-1" }],
      ]),
      clock: () => 1_000,
      ...cognitionOptions,
    });
    await run(await openLayer(), stores, openLayer);
  } finally {
    await stores.close();
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}

const TOOL_CONTEXT: ToolCallContext = {
  sessionId: "session-1",
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
  signal: new AbortController().signal,
};

const plotDesigner = {
  modelName: "architect",
  model: { id: "unused-architect", async generate() { throw new Error("Unexpected design request"); } },
  domainSpec: {
    domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Beds and trays support crops.",
    cultivationRules: { substrateLabels: ["bed", "tray"], crops: [{ crop: "grain", property: "stage", matureValue: 3, plantWith: "kernel" }] },
  },
} satisfies NonNullable<CognitionOptions["blueprintDesigner"]>;

async function analyzeEconomics(layer: CognitionLayer, operation: CognitiveAnalysisResult["operation"], inputs: Record<string, unknown> = {}) {
  const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
  const response = await tool.handler({
    operation, moduleIds: ["economics"], inputRefs: [],
    ...(operation === "evaluate" && { subject: { kind: "project", projectId: "estimate" } }), ...inputs,
  }, TOOL_CONTEXT);
  assert.equal(response.status, "completed", response.content);
  const body = JSON.parse(response.content) as CognitiveAnalysisResult;
  assert.equal(body.operation, operation);
  return body;
}

async function economicEvaluation(layer: CognitionLayer, inputs: Record<string, unknown> = {}): Promise<EconomicDomainResults> {
  const body = await analyzeEconomics(layer, "evaluate", inputs);
  assert.equal(body.operation, "evaluate");
  const domain = body.result.domainResults?.[0]?.result;
  assert.ok(domain?.kind === "economic", body.result.summary);
  return domain.value;
}

const holdingsWorld = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
const holdingsScope = { type: "agent", agentId: "agent-1" } as const;
const expenditure: ObservedExpenditureBaseline = {
  projectWorkspaceId: "project-7", targetMilestoneId: "milestone-2", approachId: "approach-1",
  expectedStages: 4, closedStagesWithoutMilestone: 2, totalOnlineMs: 900, reworkAndUpkeepOnlineMs: 300,
  totalMovementOnlineMs: 150, totalKnownCommuteM: 12, detourCount: 1, setbackCount: 0,
  topLosses: [{ resource: "seal", kind: "count", totalConsumed: 6, meanPerStage: 3, verifiedStageRunway: 2 }],
};
const detailedExpenditure = { ...expenditure, topLosses: Array.from({ length: 8 }, (_, i) => ({
  ...expenditure.topLosses[0]!, resource: "耗材".repeat(60) + i,
})) };

async function observeInventory(layer: CognitionLayer, items: Record<string, number>) {
  await layer.worldProvider!.ingest({ world: holdingsWorld, observations: [{
    kind: "assertion", world: holdingsWorld, observationId: "inventory",
    subject: { kind: "entity", worldId: WORLD.worldId, entityId: "pilot" },
    property: { namespace: "game", name: "inventory" }, origin: "observed", observedAt: 1_000, recordedAt: 1_000,
    source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 1_000 }, evidenceRefs: [],
    value: { type: "json", schemaId: "holdings", value: { items } },
  }] }, { scope: holdingsScope });
}

describe("createCognitionLayer", () => {
  it("reads carried and stored supplies behind unrelated entity pages in SQLite", async () => {
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent", agentId: "agent-1" } as const;
    const reading = {
      kind: "assertion", world, origin: "observed", observedAt: 1_000, recordedAt: 1_000,
      source: { kind: "direct_observation", recordedAt: 1_000, sourceId: "gridworld" }, evidenceRefs: [],
    } as const;
    const background: WorldObservationInput[] = Array.from({ length: 513 }, (_, index) => ({
      ...reading, observationId: `reading-${index}`,
      subject: { kind: "entity", worldId: world.worldId, entityId: `entity:${index}` },
      property: { namespace: "game", name: "label" }, value: { type: "string", value: "neighbor" },
    }));
    for (let index = 0; index < 520; index++) {
      background.push({
        ...reading, observationId: `site-${index}`,
        subject: { kind: "object", worldId: world.worldId, objectId: `cell:${index}` },
        property: { namespace: "game", name: "label" }, value: { type: "string", value: "site" },
      });
    }
    background.push({
      ...reading, observationId: "depot",
      subject: { kind: "object", worldId: world.worldId, objectId: "depot" },
      property: { namespace: "game", name: "last_reading" },
      value: { type: "json", schemaId: "report", value: { items: { probe: 3 } } },
    });
    for (const kind of ["entity", "object"] as const) {
      const self = kind === "entity" ? { kind, worldId: world.worldId, entityId: "player:pilot" }
        : { kind, worldId: world.worldId, objectId: "player:pilot" };
      const observations: WorldObservationInput[] = [...background, {
        ...reading, observationId: "equipment", subject: self,
        origin: "reported", source: { ...reading.source, kind: "adapter_report" },
        property: { namespace: "game", name: "inventory.slot.9" },
        value: { type: "json", schemaId: "stack", value: { name: "probe", count: 1, durabilityUsed: 8, maxDurability: 20 } },
      }];
      await withCognition(async (layer) => {
        for (let start = 0; start < observations.length; start += 128) {
          await layer.worldProvider!.ingest({ world, observations: observations.slice(start, start + 128) }, { scope });
        }
        const result = await economicEvaluation(layer);
        assert.partialDeepStrictEqual(result.resourceEconomy.snapshots, [{
          resource: { resourceId: "probe" }, accessible: { value: 1 }, observed: { value: 4 },
        }], kind);
        const [probe] = result.resourceEconomy.snapshots;
        assert.match(probe!.unknownReason!, /carried durability.*12\/20 remaining/, kind);
        assert.equal(probe!.accessible?.evidence[0]?.relation, "supports", kind);

        const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
        const rawEval = await tool.handler({
          operation: "evaluate", moduleIds: ["economics"], inputRefs: [],
          subject: { kind: "project", projectId: "estimate" },
        }, TOOL_CONTEXT);
        assert.equal(rawEval.status, "completed", rawEval.content);
        const evalBody = JSON.parse(rawEval.content) as CognitiveAnalysisResult;
        assert.equal(evalBody.status, "complete", rawEval.content);
        assert.equal(evalBody.diagnostics.truncated, false, rawEval.content);
        const controller = new AbortController();
        setImmediate(() => controller.abort());
        const cancelled = await tool.handler({ operation: "context", moduleIds: ["economics"] },
          { ...TOOL_CONTEXT, signal: controller.signal });
        assert.equal(cancelled.metadata?.errorCode, "cancelled", kind);
      }, { cognitiveStates: new Map(), selfSubject: { kind, id: "player:pilot" } });
    }
  });

  it("counts every container within the economic evidence budget and retains repeated tool wear readings", async () => {
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent", agentId: "agent-1" } as const;
    const self = { kind: "object", worldId: world.worldId, objectId: "pilot" } as const;
    const base = { kind: "assertion", world, origin: "observed", observedAt: 1_000, recordedAt: 1_000,
      source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 1_000 }, evidenceRefs: [] } as const;
    const observations: WorldObservationInput[] = Array.from({ length: 257 }, (_, index) => ({
      ...base, observationId: `supply-${index}`,
      ...(index === 256 ? { origin: "reported", source: { ...base.source, kind: "adapter_report" } } as const : {}),
      subject: { kind: "object", worldId: world.worldId, objectId: `store-${index}` },
      property: { namespace: "game", name: "contents" },
      value: { type: "json", schemaId: "holdings", value: { items: { strip: 1 } } },
    }));
    for (const [slot, durability] of [1, 2, 3, 4, 5, 5].entries()) {
      observations.push({ ...base, observationId: `slot-${slot}`, subject: self,
        property: { namespace: "game", name: `inventory.slot.${slot}` },
        value: { type: "json", schemaId: "stack", value: { name: "probe", count: 1, durability } } });
    }
    await withCognition(async (layer) => {
      for (let index = 0; index < observations.length; index += 128) {
        await layer.worldProvider!.ingest({ world, observations: observations.slice(index, index + 128) }, { scope });
      }
      const result = await economicEvaluation(layer);
      const strip = result.resourceEconomy.snapshots.find((entry) => entry.resource.resourceId === "strip");
      const probe = result.resourceEconomy.snapshots.find((entry) => entry.resource.resourceId === "probe");
      assert.partialDeepStrictEqual(strip?.observed, { status: "known", value: 257 });
      assert.match(strip?.unknownReason ?? "", /257 in observed and reported storage/);
      assert.ok(strip?.observed?.evidence.some((ref) => ref.relation === "observed_at"));
      assert.ok(strip?.observed?.evidence.some((ref) => ref.relation === "supports"));
      assert.partialDeepStrictEqual(probe?.accessible, { status: "known", value: 6 });
      assert.match(probe?.unknownReason ?? "", /carried durability 1, 2, 3, 4, 5 \(2 stacks\)/);
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const reply = await tool.handler({ operation: "context", moduleIds: ["economics"] }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      const analysis = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.ok(analysis.diagnostics.issues.some((issue) => issue.code === "holding_references_truncated"));
    }, { cognitiveStates: new Map(), selfSubject: { kind: self.kind, id: self.objectId } });
  });

  it("keeps large live holdings and facility surveys within the tool response budget", async (t) => {
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent", agentId: "agent-1" } as const;
    const base = {
      kind: "assertion", world, origin: "observed", observedAt: 1_000, recordedAt: 1_000,
      source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 1_000 }, evidenceRefs: [],
    } as const;
    const located = (objectId: string) => ({
      kind: "object" as const, worldId: world.worldId, objectId,
      locationRef: { providerId: "gridworld", resourceType: "position", resourceId: objectId },
    });
    const resource = (id: number) => `resource-${String(id).padStart(2, "0")}`;
    const observations: WorldObservationInput[] = Array.from({ length: 600 }, (_, i) => ({
      ...base, observationId: `sensor-${i}`, subject: located(`cell-${i}`),
      property: { namespace: "game", name: ["block.name", "world.support_block", "view.target_block"][i % 3]! },
      value: { type: "string", value: "stone" },
    }));
    for (let i = 0; i < 40; i++) {
      const count = i < 20 ? i + 10 : i < 38 ? 999 : 1;
      observations.push({
        ...base, observationId: `depot-${i}`, subject: located(`depot-${i}:bay/5–7`),
        property: { namespace: "game", name: "container.contents" },
        value: { type: "json", schemaId: "container", value: { name: "Depot", stale: i >= 20,
          items: { [resource(2 * i + 1)]: count, [resource(2 * i)]: count, ...(i === 0 ? { "resource-78": 2 } : {}) } } },
      });
    }
    observations.push({
      ...base, observationId: "inventory", subject: { kind: "entity", worldId: world.worldId, entityId: "pilot" },
      origin: "reported", source: { ...base.source, kind: "adapter_report" },
      property: { namespace: "game", name: "inventory" },
      value: { type: "json", schemaId: "holdings", value: { items: { "resource-00": 3, "resource-76": 1, "resource-78": 1 } } },
    });
    let needs = [{ resource: "game:resource-76", quantity: 3 }];
    await withCognition(async (layer) => {
      for (let i = 0; i < observations.length; i += 128) {
        await layer.worldProvider!.ingest({ world, observations: observations.slice(i, i + 128) }, { scope });
      }
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const stockTargets = [{ resourceId: "game:resource-78", reserve: 3 }];
      const candidates = [
        { id: "inspect", label: "Inspect", resources: [{ resourceId: "game:resource-79", amount: 1 }] },
        { id: "compare", label: "Compare", resources: [{ resourceId: "resource-79", amount: 2 }] },
      ];
      for (const moduleIds of [["environment"], ["economics"], ["economics", "environment"]]) {
        for (const operation of ["context", "evaluate"] as const) {
          const label = `${moduleIds.join(" + ")} ${operation}`;
          await t.test(label, async (testCase) => {
            const economic = moduleIds.includes("economics");
            const facilities = moduleIds.includes("environment");
            const reply = await tool.handler({
              moduleIds, operation, ...(operation === "evaluate" ? { subject: { kind: "project", projectId: "survey" } } : {}),
              ...(economic ? { stockTargets, candidates } : {}),
            }, TOOL_CONTEXT);
            assert.equal(reply.status, "completed", reply.content);
            const bytes = Buffer.byteLength(reply.content, "utf8");
            assert.ok(bytes <= 32_768, `${label}: ${bytes} bytes`);
            testCase.diagnostic(`${bytes} UTF-8 bytes`);
            const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
            assert.equal(body.diagnostics.completeness, "partial");
            assert.equal(body.diagnostics.truncated, true);
            assert.ok(body.trace.retrievedRefs.length <= 12);
            assert.ok(Buffer.byteLength(JSON.stringify(body.trace.retrievedRefs), "utf8") <= 2048);
            assert.ok(body.trace.retrievedRefs.every((ref) => !ref.resourceId.includes("cell-")));
            const sampling = body.diagnostics.issues.find((issue) => issue.code === "holding_snapshots_truncated");
            const kept = Number(sampling?.message.match(/bounded to (\d+) priority holdings/)?.[1]);
            if (economic) {
              assert.ok(kept >= 2 && kept < 24, sampling?.message);
              assert.partialDeepStrictEqual(sampling, {
                providerId: "economics", retryable: false,
                message: `Recognized 80 resource holdings; itemized output is bounded to ${kept} priority holdings (pass stockTargets to inspect specific resources).`,
              });
              assert.ok(body.diagnostics.issues.some((issue) => issue.code === "holding_references_truncated"));
              assert.ok(body.trace.retrievedRefs.some((ref) => ref.resourceId.includes("depot-39")), "Keep evidence for the requested remembered resource");
            }
            if (facilities) {
              assert.partialDeepStrictEqual(body.diagnostics.issues.find((issue) => issue.code === "facility_components_truncated"), {
                providerId: "environment", retryable: false,
                message: "Observed facility components or references exceeded the response budget cap; showing a bounded sample.",
              });
            }
            if (body.operation === "context") {
              if (economic) assert.match(body.result.findings.map((row) => row.summary).join("\n"), /resource-78.*1 available, short 2/);
              return;
            }
            if (economic) {
              const economy = body.result.domainResults?.find((row) => row.moduleId === "economics")?.result;
              assert.equal(economy?.kind, "economic", label);
              const snapshots = economy.value.resourceEconomy.snapshots;
              const ids = snapshots.map((row) => row.resource.resourceId);
              assert.equal(ids.length, kept);
              const economicBytes = Buffer.byteLength(JSON.stringify(economy.value), "utf8");
              assert.ok(economicBytes <= 12_288, label);
              testCase.diagnostic(`${kept} itemized holdings, ${economicBytes} economic domain bytes`);
              assert.ok(ids.includes("resource-78") && ids.includes("resource-79"), label);
              const unrequested = ids.filter((id) => id !== "resource-78" && id !== "resource-79");
              assert.ok(unrequested.length > 0, label);
              assert.deepEqual(unrequested, ["resource-38", "resource-39", "resource-36", "resource-37",
                "resource-34", "resource-35", "resource-32", "resource-33"].slice(0, unrequested.length), label);
              assert.partialDeepStrictEqual(economy.value.stockGap?.gaps, [{ available: 1, gap: 2 }]);
              const target = snapshots.find((entry) => entry.resource.resourceId === "resource-78")!;
              assert.partialDeepStrictEqual(target, { accessible: { value: 1 }, observed: { value: 3 }, estimated: { value: 1 } });
              assert.deepEqual(target.evidence.map((ref) => ref.relation).sort(), ["observed_at", "supports"]);
              assert.deepEqual(economy.value.stockGap!.gaps[0]!.evidence, target.evidence);
              assert.partialDeepStrictEqual(economy.value.opportunityCost?.opportunityCosts[0]?.alternatives, [{
                alternativeId: "compare", resourceDifferences: [{ resource: { resourceId: "resource-79" }, difference: -1 }],
              }]);
            }
            if (facilities) {
              const facility = body.result.domainResults?.find((row) => row.moduleId === "environment")?.result;
              assert.equal(facility?.kind, "environment", label);
              const structure = facility.value.structure!;
              const facilityBytes = Buffer.byteLength(JSON.stringify(facility.value), "utf8");
              assert.ok(facilityBytes <= 8192, label);
              testCase.diagnostic(`${structure.components.length} itemized components, ${facilityBytes} environment domain bytes`);
              assert.ok(structure.components.length > 0 && structure.components.length <= 32);
              assert.ok(structure.components.every((row) => row.kind === "container.contents" && row.evidence.length <= 2));
              assert.ok(structure.evidence.length <= 24);
              assert.equal(new Set(structure.evidence.map((ref) => ref.id)).size, structure.evidence.length);
            }
          });
        }
      }
      const withNeeds = await economicEvaluation(layer);
      assert.ok(withNeeds.resourceEconomy.snapshots.some((entry) => entry.resource.resourceId === "resource-76"));
      assert.partialDeepStrictEqual(withNeeds.projectEconomy?.requirements, [{ available: 1, status: "short" }]);
      needs = [];
      const overview = await tool.handler({
        operation: "evaluate", moduleIds: ["economics", "environment"], subject: { kind: "project", projectId: "overview" },
      }, TOOL_CONTEXT);
      assert.equal(overview.status, "completed", overview.content);
      const body = JSON.parse(overview.content) as CognitiveAnalysisResult;
      assert.equal(body.operation, "evaluate");
      assert.deepEqual(body.result.domainResults?.map((row) => row.result.kind), ["economic", "environment"]);
    }, {
      cognitiveStates: new Map(), selfSubject: { kind: "entity", id: "pilot" },
      readActiveWorkspaceNeeds: async () => needs,
    });
  });

  it("reads reported self stacks by slot and drops cleared, inferred and unrelated entries", async () => {
    let offlineSince: number | undefined;
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent" as const, agentId: "agent-1" };
    const self = { kind: "object" as const, objectId: "pilot", worldId: WORLD.worldId };
    const depot = { ...self, objectId: "depot" };
    const facts = [
      ["inventory.slot.1", { name: "wire", count: 2 }, "reported", self],
      ["inventory.slot.2", { item: "wire", quantity: 3 }, "reported", self],
      ["holding", { id: "stock", quantity: 1 }, "reported", self],
      ["slot", { resourceId: "spare", count: 0 }, "observed", self],
      ["inventory.slot.3", null, "reported", self],
      ["inventory.slot.4", { count: 77, wear: 22 }, "reported", self],
      ["inventory.slot.5", { item: "debt", count: -2 }, "reported", self],
      ["inventory.slot.6", { name: "guess", count: 80 }, "inferred", self],
      ["inventory.slot.7", { name: "prior", count: 90, fromPriorSession: true }, "reported", self],
      ["inventory.slot.8", { name: "incomplete" }, "reported", self],
      ["weather", { name: "cloud", count: 60 }, "reported", self],
      ["inventory", { stock: 4 }, "reported", self],
      ["slots", [null, []], "observed", self],
      ["holdings", { items: null, metadata: 18 }, "reported", self],
      ["container.contents", { items: { wire: 7 } }, "observed", depot],
      ["container.report", { items: { stock: 3 } }, "reported", depot],
      ["container.remembered", { items: { wire: 12 } }, "reported", depot],
    ] as const;
    const observations: WorldObservationInput[] = facts.map(([name, value, origin, subject], index) => ({
      kind: "assertion", world, subject, observationId: `fact-${index}`,
      property: { namespace: "game", name }, origin, observedAt: 900, assertedAt: 900, recordedAt: 900,
      source: { kind: origin === "observed" ? "direct_observation" : origin === "reported" ? "adapter_report" : "model_inference",
        sourceId: "gridworld", recordedAt: 900 },
      value: { type: "json", schemaId: "fact", value }, evidenceRefs: [],
    }));
    await withCognition(async (layer) => {
      const provider = layer.worldProvider!;
      await provider.ingest({ world, cursor: "one", observations }, { scope });
      const first = await economicEvaluation(layer);
      assert.deepEqual(first.resourceEconomy.availability.map((row) => [row.resource.resourceId, row.available]).sort(),
        [["spare", 0], ["stock", 5], ["wire", 5]]);
      const stock = first.resourceEconomy.snapshots.find((row) => row.resource.resourceId === "stock")!;
      assert.match(stock.unknownReason!, /3 in reported storage/);
      const wire = first.resourceEconomy.snapshots.find((row) => row.resource.resourceId === "wire")!;
      assert.partialDeepStrictEqual(wire, {
        observed: { value: 12 }, estimated: { value: 12, evidence: [{ relation: "supports" }] },
        accessible: { value: 5, evidence: [{ relation: "supports" }, { relation: "supports" }] },
      });
      assert.ok(wire.observed?.evidence.some((ref) => ref.relation === "observed_at"));
      const old = observations[0]!;
      const withdrawn = observations[2]!;
      assert.equal(old.kind, "assertion");
      await provider.ingest({ world, cursor: "two", observations: [{
        ...old, observationId: "slot-cleared", observedAt: 1_000, assertedAt: 1_000, recordedAt: 1_000,
        value: { type: "json", schemaId: "fact", value: null },
      }, {
        kind: "retraction", observationId: "report-withdrawn", targetObservationId: withdrawn.observationId,
        world, subject: self, property: withdrawn.property, origin: "reported", assertedAt: 1_000, recordedAt: 1_000,
        source: { kind: "adapter_report", sourceId: "gridworld", recordedAt: 1_000 }, evidenceRefs: [],
      }] }, { scope });
      const next = await economicEvaluation(layer);
      assert.equal(next.resourceEconomy.availability.find((row) => row.resource.resourceId === "wire")?.available, 3);
      assert.equal(next.resourceEconomy.availability.find((row) => row.resource.resourceId === "stock")?.available, 4);
      offlineSince = 950;
      const afterOffline = await economicEvaluation(layer);
      assert.deepEqual([...afterOffline.resourceEconomy.unknownResourceIds].sort(), ["stock", "wire"]);
      assert.deepEqual(afterOffline.resourceEconomy.availability.map((row) => [row.resource.resourceId, row.available]).sort(),
        [["stock", undefined], ["wire", undefined]]);
      assert.deepEqual(afterOffline.resourceEconomy.snapshots.map((row) =>
        [row.resource.resourceId, row.estimated?.status === "known" ? row.estimated.value : undefined]).sort(),
        [["stock", 3], ["wire", 19]]);
      const refreshed: WorldObservationInput[] = [
        { ...old, subject: self, property: { namespace: "game", name: "inventory.slot.1" },
          value: { type: "json" as const, schemaId: "fact", value: { item: "wire", count: 4 } } },
        { ...old, subject: depot, property: { namespace: "game", name: "storage.current-report" },
          value: { type: "json" as const, schemaId: "fact", value: { items: { wire: 2 } } } },
        { ...old, subject: depot, property: { namespace: "game", name: "storage.current-observation" },
          origin: "observed" as const, source: { kind: "direct_observation" as const, sourceId: "gridworld", recordedAt: 1_001 },
          value: { type: "json" as const, schemaId: "fact", value: { items: { wire: 1 } } } },
      ].map((row, index) => ({ ...row, observationId: `refreshed-${index}`, observedAt: 1_001, assertedAt: 1_001, recordedAt: 1_001 }));
      await provider.ingest({ world, cursor: "three", observations: refreshed }, { scope });
      const latest = (await economicEvaluation(layer)).resourceEconomy.snapshots.find((row) => row.resource.resourceId === "wire")!;
      assert.partialDeepStrictEqual(latest, { observed: { value: 7 }, accessible: { value: 4 }, estimated: { value: 19 } });
      assert.match(latest.unknownReason!, /3 in observed and reported storage/);
    }, {
      cognitiveStates: new Map(), selfSubject: { kind: "object", id: "pilot" }, offlineSince: () => offlineSince,
      worldFreshnessPolicy: { rules: ["container.remembered", "inventory.slot.7"].map((name) =>
        ({ property: { namespace: "game", name }, maxAgeMs: 50 })) },
    });
  });
  it("bases availability on fresh self holdings and preserves evidence for observed and remembered storage", async () => {
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent" as const, agentId: "agent-1" };
    for (const kind of ["entity", "object"] as const) {
      await withCognition(async (layer) => {
        const self = kind === "entity"
          ? { kind, entityId: "pilot", worldId: WORLD.worldId }
          : { kind, objectId: "pilot", worldId: WORLD.worldId };
        const observations = [
          { id: "self", subject: self, items: { fiber: 3, empty: 0 } },
          { id: "fresh", subject: { kind: "object" as const, objectId: "depot", worldId: WORLD.worldId }, items: { fiber: 4, local: 2 } },
          { id: "memory", subject: { kind: "object" as const, objectId: "old-depot", worldId: WORLD.worldId }, items: { fiber: 9, remote: 8 } },
          { id: "other", subject: { kind: "entity" as const, entityId: "neighbor", worldId: WORLD.worldId }, items: { fiber: 75 } },
        ].map(({ id, subject, items }) => ({
          kind: "assertion" as const, observationId: id, world, subject,
          property: { namespace: "game", name: "inventory" }, origin: "observed" as const,
          observedAt: 1_000, recordedAt: 1_000, source: { kind: "direct_observation" as const, recordedAt: 1_000, sourceId: "gridworld" },
          evidenceRefs: [], value: { type: "json" as const, schemaId: "holdings", value: { items, stale: id === "memory" } },
        }));
        await layer.worldProvider!.ingest({ world, cursor: "holdings", observations }, { scope });
        const facts = await layer.worldProvider!.getCurrent({ world }, { scope });
        const selfFact = facts.items.find((row) => row.subject.kind === self.kind &&
          (row.subject.kind === "entity" ? row.subject.entityId : row.subject.objectId) === "pilot")!;
        const { resourceEconomy } = await economicEvaluation(layer);
        const availability = resourceEconomy.availability.map((row) => [row.resource.resourceId, row.status, row.available]);
        assert.deepEqual(availability.sort(), [
          ["empty", "known", 0], ["fiber", "known", 3], ["local", "unknown", undefined], ["remote", "unknown", undefined],
        ], `self ${kind}`);
        const fiber = resourceEconomy.snapshots.find((row) => row.resource.resourceId === "fiber")!;
        assert.partialDeepStrictEqual(fiber, {
          observed: { value: 7, source: "observed" }, estimated: { value: 9, source: "estimated" },
          accessible: { value: 3, evidence: [{ source: selfFact.ref }] },
          reserved: { value: 0, source: "reserved" }, committed: { value: 0, source: "committed" },
        });
        assert.deepEqual(fiber.accessible?.evidence.map((ref) => ref.source), [selfFact.ref]);
        assert.match(fiber.unknownReason!, /baseline/i);
        const assessment = await economicEvaluation(layer, { stockTargets: [
          { id: "minimum", resourceId: "fiber", reserve: 5, protected: 1, note: "example" },
          { resourceId: "empty", reserve: 3 },
          { resourceId: "remote", reserve: 2 },
          { resourceId: "absent", reserve: 1 },
        ] });
        assert.deepEqual(assessment.stockGap?.gaps.map((gap) =>
          [gap.targetId, gap.status, gap.available, gap.gap, gap.protectedGap]), [
          ["minimum", "known", 3, 2, -2], ["empty", "known", 0, 3, undefined],
          ["remote", "unknown", undefined, undefined, undefined],
          ["absent", "unknown", undefined, undefined, undefined],
        ], `stock targets for self ${kind}`);
        assert.match(assessment.stockGap!.gaps[2]!.reason!, /8 in remembered storage \(unverified\)/);
        assert.match(assessment.stockGap!.gaps[3]!.reason!, /no resource snapshot/);
      }, { cognitiveStates: new Map(), selfSubject: { kind, id: "pilot" } });
    }
  });

  it("binds stock targets, workspace needs and candidate costs to exact or unambiguous resource names", async () => {
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent", agentId: "agent-1" } as const;
    for (const [held, requested] of [["alloy", "game:alloy"], ["game:alloy", "alloy"]] as const) {
      await withCognition(async (layer) => {
        await layer.worldProvider!.ingest({ world, observations: [{
          kind: "assertion", world, observationId: "inventory",
          subject: { kind: "entity", worldId: world.worldId, entityId: "pilot" },
          property: { namespace: "game", name: "inventory" }, origin: "observed", observedAt: 1_000, recordedAt: 1_000,
          source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 1_000 }, evidenceRefs: [],
          value: { type: "json", schemaId: "holdings", value: { items: {
            [held]: 3, "materials:rolled_sheet": 4, "ns1:ingot": 5, "ns2:ingot": 8,
          } } },
        }] }, { scope });
        const candidates = [{ id: "measure", label: "Measure", resources: [{ resourceId: requested, amount: 1 }] }];
        const assessment = await economicEvaluation(layer, { candidates, stockTargets: [
          { resourceId: requested, reserve: 4 }, { resourceId: " other:sub:ROLLED - SHEET ", reserve: 5 },
          { resourceId: "ingot", reserve: 6 }, { resourceId: " ns2:ingot ", reserve: 7 },
        ] });
        assert.deepEqual(assessment.stockGap?.gaps.map((gap) => [gap.resource.resourceId, gap.status, gap.available]), [
          [held, "known", 3], ["materials:rolled_sheet", "known", 4], ["ingot", "unknown", undefined], ["ns2:ingot", "satisfied", 8],
        ], requested);
        assert.match(assessment.stockGap!.gaps[2]!.reason!, /no resource snapshot/, requested);
        assert.equal(assessment.opportunityCost?.candidates[0]?.resources[0]?.resource.resourceId, held, requested);
        const project = (await economicEvaluation(layer)).projectEconomy;
        assert.partialDeepStrictEqual(project?.requirements, [{ resource: { resourceId: held }, status: "covered", available: 3 }], requested);
      }, {
        cognitiveStates: new Map(), selfSubject: { kind: "entity", id: "pilot" },
        readActiveWorkspaceNeeds: async () => [{ resource: requested, quantity: 2 }],
      });
    }
  });

  it("preserves requested quantities and evidence within the combined economics budget", async () => {
    const ref = { id: "inventory", relation: "observed_at",
      source: { providerId: "p", resourceType: "observation", resourceId: "inventory" } };
    const snapshots = Array.from({ length: 16 }, (_, i) => {
      const amount = (source: string, value: number) => ({ status: "known", value, unit: "count", source, evidence: [ref] });
      return {
        id: `s${i}`, resource: { providerId: "p", resourceType: "r", resourceId: `r${i}` }, asOf: 1,
        observed: amount("observed", i + 3), accessible: amount("accessible", i + 1), estimated: amount("estimated", i + 2),
        reserved: { ...amount("reserved", 0), evidence: [] }, committed: { ...amount("committed", 0), evidence: [] },
        evidence: [ref], unknownReason: "Carried durability: " + "123, ".repeat(240),
      };
    });
    await withCognition(async (layer) => {
      const analyze = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const reply = await analyze.handler({ operation: "evaluate", moduleIds: ["economics", "environment"],
        subject: { kind: "project", projectId: "stock" },
        stockTargets: snapshots.map(({ resource }) => ({ resourceId: resource.resourceId, reserve: 1 })),
        candidates: [{ id: "option", label: "Option", resources: [{ resourceId: "r0", amount: 1 }] }],
      }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      assert.ok(Buffer.byteLength(reply.content) <= 32_768);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.equal(body.operation, "evaluate");
      assert.equal(body.diagnostics.truncated, true);
      assert.equal(body.diagnostics.completeness, "partial");
      assert.ok(body.diagnostics.issues.some((issue) => issue.code === "holding_snapshots_truncated"));
      const domainResult = body.result.domainResults?.find((entry) => entry.moduleId === "economics")?.result;
      assert.equal(domainResult?.kind, "economic");
      const domain = domainResult.value;
      assert.deepEqual(domain.stockGap?.gaps.map((gap) => gap.available),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
      assert.equal(domain.opportunityCost?.candidates[0]?.candidateId, "option");
      assert.ok(domain.resourceEconomy.snapshots.length > 0 && domain.resourceEconomy.snapshots.length < 16);
      for (const [i, row] of domain.resourceEconomy.snapshots.entries()) {
        assert.partialDeepStrictEqual(row, { resource: { resourceId: `r${i}` }, observed: { value: i + 3 },
          accessible: { value: i + 1 }, estimated: { value: i + 2 }, evidence: [ref] });
        assert.ok((row.unknownReason?.length ?? 0) <= 140);
      }
      assert.ok(Buffer.byteLength(JSON.stringify(domain)) <= 10_240);

      const smaller = await economicEvaluation(layer, { moduleIds: ["economics", "environment"],
        stockTargets: ["r0", "r1", "r2"].map((resourceId) => ({ resourceId, reserve: 1 })),
      });
      assert.deepEqual(smaller.resourceEconomy.snapshots.slice(0, 3).map((row) => row.resource.resourceId), ["r0", "r1", "r2"]);
      assert.ok(Buffer.byteLength(JSON.stringify(smaller)) <= 10_240);
    }, { cognitiveStates: new Map<string, unknown>([["economics", { snapshots }], ["environment", { facilityId: "site" }]]) });
  });

  it("assigns compact target IDs around reserved stock target IDs", async () => {
    await withCognition(async (layer) => {
      const result = await economicEvaluation(layer, { stockTargets: [
        { resourceId: "a".repeat(33), reserve: 1 },
        { resourceId: "target-1", reserve: 2 },
        { resourceId: "other", id: "target-2", reserve: 3 },
      ] });
      assert.deepEqual(result.stockGap?.gaps.map((gap) => gap.targetId), ["target-3", "target-1", "target-2"]);
    });
  });

  it("fits candidate details alongside sixteen multibyte stock targets", async () => {
    const benefits = Array.from({ length: 8 }, (_, i) => String(i).padEnd(512, "x"));
    const stockTargets = Array.from("abcdefghijklmnop", (suffix) => ({ resourceId: "庫".repeat(127) + suffix, reserve: 1 }));
    await withCognition(async (layer) => {
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const reply = await tool.handler({ operation: "evaluate", moduleIds: ["economics", "environment"],
        subject: { kind: "project", projectId: "survey" }, stockTargets,
        candidates: [{ id: "option", label: "Option", benefits }],
      }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      assert.ok(Buffer.byteLength(reply.content) <= 32_768);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.equal(body.operation, "evaluate");
      const domain = body.result.domainResults?.find((entry) => entry.moduleId === "economics")?.result;
      assert.equal(domain?.kind, "economic");
      assert.deepEqual(domain.value.stockGap?.gaps.map((gap) => gap.resource.resourceId), stockTargets.map((target) => target.resourceId));
      assert.equal(domain.value.stockGap?.gaps[0]?.targetId, "target-1");
      assert.equal(domain.value.opportunityCost?.candidates[0]?.candidateId, "option");
      assert.deepEqual(domain.value.opportunityCost?.candidates[0]?.benefits, benefits);
      assert.ok(Buffer.byteLength(JSON.stringify(domain.value)) <= 14_848);
      assert.ok(!body.diagnostics.issues.some((issue) => issue.code === "candidate_details_truncated"));
    }, { cognitiveStates: new Map([["environment", { facilityId: "site" }]]) });
  });

  it("bounds oversized candidate details in a mixed evaluation", async () => {
    const details = Array.from({ length: 16 }, (_, i) => String(i).padEnd(512, "x"));
    await withCognition(async (layer) => {
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const reply = await tool.handler({ operation: "evaluate", moduleIds: ["economics", "environment"],
        subject: { kind: "project", projectId: "survey" },
        candidates: [{ id: "option", label: "Option", risks: details, benefits: details, assumptions: details, unknowns: details }],
      }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      assert.ok(Buffer.byteLength(reply.content) <= 32_768);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.equal(body.operation, "evaluate");
      const domain = body.result.domainResults?.find((row) => row.moduleId === "economics")?.result;
      assert.equal(domain?.kind, "economic");
      assert.equal(domain.value.opportunityCost?.candidates[0]?.candidateId, "option");
      assert.ok(Buffer.byteLength(JSON.stringify(domain.value.opportunityCost)) <= 5120);
      assert.partialDeepStrictEqual(body.diagnostics, { completeness: "partial", truncated: true });
      assert.ok(body.diagnostics.issues.some((issue) => issue.code === "candidate_details_truncated"));

      const resources = Array.from({ length: 16 }, (_, i) => ({ resourceId: `r${i}`, amount: 1 }));
      const structural = await tool.handler({ operation: "evaluate", moduleIds: ["economics", "environment"],
        subject: { kind: "project", projectId: "survey" },
        candidates: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, label: `Candidate ${i}`, resources })),
      }, TOOL_CONTEXT);
      assert.equal(structural.status, "completed", structural.content);
      assert.ok(Buffer.byteLength(structural.content) <= 32_768);
      const summary = JSON.parse(structural.content) as CognitiveAnalysisResult;
      assert.equal(summary.operation, "evaluate");
      const economic = summary.result.domainResults?.find((row) => row.moduleId === "economics")?.result;
      assert.equal(economic?.kind, "economic");
      assert.equal(economic.value.opportunityCost, undefined);
      assert.ok(summary.diagnostics.issues.some((issue) => issue.code === "candidate_comparison_omitted"));
    }, { cognitiveStates: new Map([["environment", { facilityId: "site" }]]) });
  });

  it("keeps stock assessments for live multi-stack targets in a mixed survey", async (t) => {
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent", agentId: "agent-1" } as const;
    const ids = Array.from({ length: 16 }, (_, index) => `tool-${index}`);
    const observations: WorldObservationInput[] = ids.flatMap((id) => [0, 1].map((batch) => ({
      kind: "assertion", world, observationId: `${id}-${batch}`, origin: "observed", observedAt: 1000, recordedAt: 1000,
      subject: { kind: "entity", worldId: WORLD.worldId, entityId: "pilot" },
      source: { kind: "direct_observation", recordedAt: 1000, sourceId: "gridworld" }, evidenceRefs: [],
      property: { namespace: "game", name: `inventory.${id}.${batch}` },
      value: { type: "json", schemaId: "stock", value: { items: Array.from({ length: 40 }, (_, slot) => ({
        item: id, count: 1, durability: 1_000_000_000_000_000 + 40 * batch + slot,
      })) } },
    })));
    await withCognition(async (layer) => {
      await layer.worldProvider!.ingest({ world, observations }, { scope });
      const analyze = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const reply = await analyze.handler({ operation: "evaluate", moduleIds: ["economics", "environment"],
        subject: { kind: "project", projectId: "survey" }, stockTargets: ids.map((resourceId) => ({ resourceId, reserve: 81 })),
        candidates: [{ id: "option", label: "Option", resources: ids.map((resourceId) => ({ resourceId, amount: 1 })) }],
      }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      assert.ok(Buffer.byteLength(reply.content) <= 32_768);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.equal(body.operation, "evaluate");
      const economy = body.result.domainResults?.find((entry) => entry.moduleId === "economics")?.result;
      assert.equal(economy?.kind, "economic");
      assert.equal(economy.value.stockGap?.gaps.length, 16);
      assert.ok(economy.value.stockGap.gaps.every((gap) => gap.available === 80 && gap.gap === 1));
      assert.ok(economy.value.resourceEconomy.snapshots.length > 0);
      const domainBytes = Buffer.byteLength(JSON.stringify(economy.value));
      assert.ok(domainBytes <= 10_240);
      t.diagnostic(`${economy.value.resourceEconomy.snapshots.length} displayed holdings, ${domainBytes} domain bytes, ${Buffer.byteLength(reply.content)} reply bytes`);
      assert.ok(body.diagnostics.issues.some((issue) => issue.code === "holding_snapshots_truncated"));
    }, { cognitiveStates: new Map([["environment", { facilityId: "site" }]]), selfSubject: { kind: "entity", id: "pilot" } });
  });

  it("fits smaller optional holdings after an oversized higher-count holding", async () => {
    const snapshots = Array.from({ length: 25 }, (_, i) => ({
      resource: { providerId: "p", resourceType: "r", resourceId: `r${i}` }, id: `s${i}`, asOf: 1,
      observed: { status: "known", value: 100 - i, unit: "count", source: "observed", evidence: [] },
      evidence: i === 0 ? Array.from({ length: 30 }, (_, index) => ({
        id: `reading-${index}`, relation: "observed_at", source: { providerId: "p", resourceType: "r", resourceId: "long-id".repeat(25) },
      })) : [],
    }));
    await withCognition(async (layer) => {
      const { resourceEconomy } = await economicEvaluation(layer);
      assert.equal(resourceEconomy.snapshots[0]?.resource.resourceId, "r1");
      assert.ok(resourceEconomy.snapshots.length > 1);
    }, { cognitiveStates: new Map([["economics", { snapshots }]]) });
  });

  it("keeps every referenced holding when a request spans more than 24 resource types", async () => {
    const snapshots = Array.from({ length: 27 }, (_, i) => ({
      id: `s${i}`, resource: { providerId: "p", resourceType: "r", resourceId: `r${i}` },
      unknownReason: "No counts", evidence: [], asOf: 1,
    }));
    const requested = snapshots.slice(2).map((row) => row.resource.resourceId);
    const stockTargets = requested.slice(0, 16).map((resourceId) => ({ resourceId, reserve: 1 }));
    const candidates = [{ id: "option", label: "Option", resources: requested.slice(16).map((resourceId) => ({ resourceId, amount: 1 })) }];
    await withCognition(async (layer) => {
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const reply = await tool.handler({ operation: "context", moduleIds: ["economics"], stockTargets, candidates }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.match(body.result.summary, /25 resources/);
      assert.match(body.diagnostics.issues.find((issue) => issue.code === "holding_snapshots_truncated")!.message,
        /Recognized 27 resource holdings; itemized output is bounded to 25 priority holdings/);
      assert.deepEqual(body.trace.retrievedRefs, []);
      assert.ok(!body.diagnostics.issues.some((issue) => issue.code === "holding_references_truncated"));
      const evaluation = await economicEvaluation(layer, { stockTargets, candidates });
      assert.deepEqual(evaluation.resourceEconomy.snapshots.map((entry) => entry.resource.resourceId), requested);
    }, { cognitiveStates: new Map([["economics", { snapshots }]]) });

    await withCognition(async (layer) => {
      const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
      await layer.worldProvider!.ingest({ world, observations: [{
        kind: "assertion", world, observationId: "inventory", origin: "observed", observedAt: 1000, recordedAt: 1000,
        subject: { kind: "entity", entityId: "pilot", worldId: WORLD.worldId },
        property: { namespace: "game", name: "inventory" }, evidenceRefs: [],
        source: { kind: "direct_observation", recordedAt: 1000, sourceId: "gridworld" },
        value: { type: "json", schemaId: "stock", value: { items: Object.fromEntries(requested.map((id) => [id, 1])) } },
      }] }, { scope: { type: "agent", agentId: "agent-1" } });
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const reply = await tool.handler({ operation: "context", moduleIds: ["economics"], stockTargets, candidates }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.match(body.result.summary, /25 resources/);
      assert.equal(body.trace.retrievedRefs.length, 1);
      assert.ok(!body.diagnostics.issues.some((issue) => issue.code === "holding_references_truncated"));
    }, { cognitiveStates: new Map(), selfSubject: { kind: "entity", id: "pilot" } });
  });

  it("compares supplied alternatives even before any holdings have been observed", async () => {
    await withCognition(async (layer) => {
      const candidates = [
        {
          id: "b", label: "Carry", resources: [{ resourceId: "parts", amount: 2, note: "estimate" }],
          time: { status: "known", value: 8, unit: "minutes" }, risks: ["delay"],
          durability: "tool wear", space: { value: 2, unit: "slots" }, benefits: ["reuse"], displaces: ["a"],
        },
        {
          id: "a", label: "Hold", resources: [{ resourceId: "parts", amount: 5 }, { resourceId: "fee" }],
          time: { status: "known", value: 3, unit: "minutes" }, risks: ["loss"],
          assumptions: ["same route"], unknowns: ["fee"],
        },
      ];
      const result = await economicEvaluation(layer, { candidates });
      const comparison = result.opportunityCost;
      assert.deepEqual(result.resourceEconomy.availability, []);
      assert.deepEqual(comparison?.candidates.map((entry) => entry.candidateId), ["b", "a"]);
      assert.partialDeepStrictEqual(comparison?.candidates[0], {
        durability: "tool wear", space: { value: 2, unit: "slots", source: "estimated", evidence: [] },
        resources: [{ status: "known", value: 2, unit: "count", note: "estimate" }],
        benefits: ["reuse"], displaces: ["a"],
      });
      assert.partialDeepStrictEqual(comparison?.opportunityCosts[0]?.alternatives[0], {
        alternativeId: "a", resourceDifferences: [
          { resource: { resourceId: "parts" }, difference: -3 }, { resource: { resourceId: "fee" }, status: "unknown" },
        ], timeDifference: 5, riskDifferences: ["delay", "loss"],
      });
      assert.deepEqual(Object.keys(comparison!).sort(), ["candidates", "opportunityCosts"]);
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const response = await tool.handler({ operation: "context", moduleIds: ["economics"], inputRefs: [], candidates }, TOOL_CONTEXT);
      assert.equal(response.status, "completed", response.content);
      const context = JSON.parse(response.content) as CognitiveAnalysisResult;
      const summaries = context.result.findings.map((finding) => finding.summary).join("\n");
      for (const expected of ["Carry", "tool wear", "2 slots", "fee unknown", "b minus a", "parts -3 count", "time 5 minutes", "delay", "loss"]) {
        assert.ok(summaries.includes(expected), `missing ${expected}: ${summaries}`);
      }
      assert.equal((await economicEvaluation(layer, { stockTargets: [{ resourceId: "parts", reserve: 0 }] })).opportunityCost, undefined);
    }, { cognitiveStates: new Map() });
  });

  it("compares recurring costs against live holdings without ranking options or changing state", async () => {
    const needs = [{ resource: "stock:plate", quantity: 7 }];
    const originalNeeds = structuredClone(needs);
    await withCognition(async (layer) => {
      await observeInventory(layer, {
        ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`stock-${i}`, 100])),
        "stock:plate": 7, "stock:filter": 1,
      });
      const world = layer.worldProvider!;
      const before = await world.getCurrent({ world: holdingsWorld }, { scope: holdingsScope });
      for (const [label, plateCost, perAttemptTime, timeBreakeven, plateBreakeven] of [
        ["known", { amount: 1, unit: "kg" }, { status: "known", value: 2, unit: "min" }, 4, 3],
        ["unknown", {}, { status: "unknown", reason: "untimed" }, "unknown", "unknown"],
      ] as const) {
        const candidates = [
          { id: "z", label: "Prepare", resources: [{ resourceId: "stock:plate", amount: 10, unit: "kg" }],
            time: { status: "known", value: 23, unit: "min" }, perAttemptTime,
            perAttemptResources: [{ resourceId: "plate", ...plateCost, note: "per batch" }, { resourceId: "filter", amount: 0 }] },
          { id: "a", label: "Direct", resources: [{ resourceId: "plate", amount: 1, unit: "kg" }],
            time: { status: "known", value: 1, unit: "min" }, perAttemptTime: { status: "known", value: 8, unit: "min" },
            perAttemptResources: [{ resourceId: "stock:plate", amount: 5, unit: "kg" }, { resourceId: "stock:filter", amount: 2 }] },
        ];
        for (const operation of ["context", "evaluate"] as const) {
          const body = await analyzeEconomics(layer, operation, { candidates });
          assert.ok(body.diagnostics.issues.some((issue) => issue.code === "holding_snapshots_truncated"), label);
          if (body.operation === "context") {
            const options = body.result.findings.filter((row) => row.kind === "economic.candidate.cost");
            assert.equal(options.length, 2, label);
            assert.ok(options[0]!.summary.includes(
              `breakeven attempts vs a (time ${timeBreakeven}, stock:plate ${plateBreakeven}, stock:filter unknown)`), label);
            assert.match(options[0]!.summary, /per attempt stock:filter 0 count/, label);
            assert.doesNotMatch(options.map((row) => row.summary).join(" "), /\b(rank|recommend|prefer|select)\w*/i, label);
            continue;
          }
          const domain = body.result.domainResults?.[0]?.result;
          assert.equal(domain?.kind, "economic", label);
          const comparison = domain.value.opportunityCost;
          assert.ok(comparison, label);
          assert.deepEqual(comparison.candidates.map((candidate) => candidate.candidateId), ["z", "a"], label);
          assert.doesNotMatch(JSON.stringify(comparison), /"[^"]*(?:rank|recommend|prefer|select|winner)[^"]*"\s*:/i, label);
          const [plate, filter] = comparison.candidates[0]!.perAttemptResources!;
          assert.deepEqual([plate!.status, plate!.value, plate!.unit, plate!.note],
            [label, label === "known" ? 1 : undefined, label === "known" ? "kg" : undefined, "per batch"], label);
          assert.deepEqual(comparison.candidates[0]!.perAttemptTime, perAttemptTime, label);
          const amortization = comparison.opportunityCosts[0]!.alternatives[0]!.amortization;
          assert.equal(amortization?.timeBreakevenAttempts, timeBreakeven, label);
          assert.equal(amortization.perAttemptTimeDifference, label === "known" ? -6 : undefined, label);
          assert.deepEqual(amortization.resourceBreakevens.map((row) => [row.resource.resourceId, row.breakevenAttempts]),
            [["stock:plate", plateBreakeven], ["stock:filter", "unknown"]], label);
          const recurringHolding = domain.value.resourceEconomy.snapshots.find((row) => row.resource.resourceId === "stock:filter");
          assert.ok(recurringHolding, label);
          assert.deepEqual(filter!.resource, recurringHolding.resource, label);
          assert.partialDeepStrictEqual(recurringHolding.accessible, { value: 1 }, label);
        }
      }
      assert.deepEqual(await world.getCurrent({ world: holdingsWorld }, { scope: holdingsScope }), before);
      assert.deepEqual(needs, originalNeeds);
    }, { cognitiveStates: new Map(), selfSubject: { kind: "entity", id: "pilot" }, readActiveWorkspaceNeeds: async () => needs });
  });

  it("bounds recurring-cost comparisons and reports when their numeric detail cannot fit", async () => {
    const longNote = "耗材".repeat(256);
    const stockTargets = Array.from("abcdefghijklmnop", (suffix) => ({ resourceId: "庫".repeat(127) + suffix, reserve: 1 }));
    const costs = [
      { id: "setup", time: 22, perAttemptTime: 2, stock: 9, perAttemptStock: 1 },
      { id: "direct", time: 0, perAttemptTime: 7, stock: 0, perAttemptStock: 4 },
    ];
    await withCognition(async (layer) => {
      for (const [label, status, note, targetCount, expectedIssue] of [
        ["comparison cap", "known", longNote, 0, "candidate_details_truncated"],
        ["unknown time reasons", "unknown", longNote, 0, "candidate_details_truncated"],
        ["remaining domain budget", "known", "耗材".repeat(50), 12, "candidate_details_truncated"],
        ["insufficient room for costs", "known", "耗材".repeat(50), 16, "candidate_comparison_omitted"],
      ] as const) {
        const time = (value: number) => status === "known" ? { status, value, unit: "min" } : { status, reason: note };
        const candidates = costs.map((row) => ({
          id: row.id, label: row.id, time: time(row.time), perAttemptTime: time(row.perAttemptTime),
          resources: [{ resourceId: "stock", amount: row.stock, note }],
          perAttemptResources: [{ resourceId: "stock", amount: row.perAttemptStock, note }, { resourceId: "seal", note }],
        }));
        if (targetCount > 0) {
          const standalone = await economicEvaluation(layer, { candidates });
          assert.equal(standalone.opportunityCost?.candidates[0]?.perAttemptResources?.[0]?.note, note, label);
        }
        const body = await analyzeEconomics(layer, "evaluate", {
          candidates, ...(targetCount > 0 && { moduleIds: ["economics", "environment"], stockTargets: stockTargets.slice(0, targetCount) }),
        });
        assert.equal(body.operation, "evaluate");
        const domain = body.result.domainResults?.[0]?.result;
        assert.equal(domain?.kind, "economic", label);
        const domainBytes = Buffer.byteLength(JSON.stringify(domain.value));
        const issues = body.diagnostics.issues.map((issue) => issue.code);
        assert.ok(issues.includes(expectedIssue), `${label} (${domainBytes} bytes): ${issues.join(", ")}`);
        assert.deepEqual(domain.value.observedExpenditureBaseline, detailedExpenditure, label);
        assert.ok(domainBytes <= 14_848, label);
        const comparison = domain.value.opportunityCost;
        if (expectedIssue === "candidate_comparison_omitted") {
          assert.equal(comparison, undefined, label);
          continue;
        }
        assert.ok(comparison, `${label}: the comparison fits after shortening descriptive text`);
        assert.ok(Buffer.byteLength(JSON.stringify(comparison)) <= 5 * 1024, label);
        for (const [index, candidate] of comparison.candidates.entries()) {
          const shortened = candidate.resources[0]!.note;
          assert.ok(shortened && shortened.length < note.length && note.startsWith(shortened), candidate.candidateId);
          assert.deepEqual(candidate.perAttemptResources?.map((cost) => [cost.resource.resourceId, cost.status, cost.value, cost.note]),
            [["stock", "known", costs[index]!.perAttemptStock, shortened], ["seal", "unknown", undefined, shortened]], candidate.candidateId);
          assert.deepEqual(candidate.perAttemptTime,
            status === "known" ? candidates[index]!.perAttemptTime : { status, reason: shortened }, candidate.candidateId);
        }
        assert.partialDeepStrictEqual(comparison.opportunityCosts[0]!.alternatives[0]!.amortization, {
          timeBreakevenAttempts: status === "known" ? 5 : "unknown", resourceBreakevens: [
            { resource: { resourceId: "stock" }, perAttemptDifference: -3, unit: "count", breakevenAttempts: 3 },
            { resource: { resourceId: "seal" }, breakevenAttempts: "unknown" },
          ],
        }, label);
      }
    }, { readObservedExpenditureBaseline: () => detailedExpenditure });
  });

  it("reads the current observed expenditure baseline with and without world holdings", async () => {
    let baseline: ObservedExpenditureBaseline | undefined;
    await withCognition(async (layer) => {
      for (const hasHoldings of [false, true]) {
        if (hasHoldings) await observeInventory(layer, { seal: 6 });
        for (baseline of [expenditure, undefined]) {
          const label = `holdings=${hasHoldings}, baseline=${baseline?.projectWorkspaceId}`;
          for (const operation of ["context", "evaluate"] as const) {
            const body = await analyzeEconomics(layer, operation);
            assert.equal(body.diagnostics.issues.some((issue) => issue.code === "state_not_supplied"),
              !hasHoldings && !baseline, label);
            if (body.operation === "context") {
              const finding = body.result.findings.find((row) => row.kind === "economic.expenditure.baseline");
              if (baseline) {
                assert.ok(finding, label);
                assert.match(finding.summary, /Observed expenditure for project-7.*approach approach-1/, label);
                assert.match(finding.summary, /seal 6 count consumed, 3 per stage, verified runway 2 stages/, label);
              } else {
                assert.equal(finding, undefined, label);
              }
            } else {
              const domain = body.result.domainResults?.[0]?.result;
              if (!hasHoldings && !baseline) {
                assert.equal(domain, undefined, label);
              } else {
                assert.equal(domain?.kind, "economic", label);
                assert.deepEqual(domain.value.observedExpenditureBaseline, baseline, label);
                assert.deepEqual(domain.value.resourceEconomy.snapshots.map((row) => row.resource.resourceId),
                  hasHoldings ? ["seal"] : [], label);
              }
            }
          }
        }
      }
    }, {
      cognitiveStates: new Map(), selfSubject: { kind: "entity", id: "pilot" },
      readActiveWorkspaceNeeds: async () => [], readObservedExpenditureBaseline: () => baseline,
    });
  });

  it("uses the baseline reader when configured and preserves the supplied economic state", async () => {
    const state = { snapshots: [], observedExpenditureBaseline: expenditure };
    for (const [label, options, expected] of [
      ["supplied", {}, expenditure],
      ["updated", { readObservedExpenditureBaseline: () => detailedExpenditure }, detailedExpenditure],
      ["cleared", { readObservedExpenditureBaseline: () => undefined }, undefined],
    ] as const) {
      await withCognition(async (layer) => {
        assert.deepEqual((await economicEvaluation(layer)).observedExpenditureBaseline, expected, label);
        assert.equal(state.observedExpenditureBaseline, expenditure, label);
      }, { cognitiveStates: new Map([["economics", state]]), ...options });
    }
  });

  it("reserves response bytes for the observed expenditure baseline before sampling optional holdings", async () => {
    let baseline: ObservedExpenditureBaseline | undefined;
    await withCognition(async (layer) => {
      await observeInventory(layer, Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`stock-${i}`, i + 1])));
      const inputs = { candidates: [{ id: "inspect", label: "Inspect", perAttemptResources: [{ resourceId: "stock-0", amount: 1 }] }] };
      const without = await economicEvaluation(layer, inputs);
      baseline = detailedExpenditure;
      const withBaseline = await economicEvaluation(layer, inputs);
      assert.deepEqual(withBaseline.observedExpenditureBaseline, baseline);
      assert.ok(withBaseline.resourceEconomy.snapshots.length < without.resourceEconomy.snapshots.length);
      assert.equal(withBaseline.resourceEconomy.snapshots[0]?.resource.resourceId, "stock-0");
      assert.ok(Buffer.byteLength(JSON.stringify(withBaseline)) <= 16_384);
    }, { cognitiveStates: new Map(), selfSubject: { kind: "entity", id: "pilot" }, readObservedExpenditureBaseline: () => baseline });
  });

  it("reads current workspace needs on demand and leaves declared targets and project state untouched", async () => {
    let reads = 0;
    let needs: { resource: string; quantity: number; note?: string }[] | undefined;
    const snapshot = {
      id: "supply", resource: { providerId: "external", resourceType: "supply", resourceId: "parts" },
      accessible: { status: "known", value: 4, unit: "count", source: "accessible", evidence: [] },
      reserved: { status: "known", value: 1, unit: "count", source: "reserved", evidence: [] },
      committed: { status: "known", value: 0, unit: "count", source: "committed", evidence: [] },
      evidence: [], asOf: 1000,
    };
    const state = { snapshots: [snapshot] };
    await withCognition(async (layer) => {
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      await tool.handler({ operation: "context", moduleIds: ["environment"], inputRefs: [] }, TOOL_CONTEXT);
      const policy = await economicEvaluation(layer, { stockTargets: [{ resourceId: "parts", reserve: 1 }] });
      assert.equal(policy.stockGap?.gaps[0]?.gap, -2);
      assert.equal(policy.projectEconomy, undefined);
      assert.equal(reads, 0);
      for (const [label, quantity, expected] of [["within", 2, "covered"], ["above", 4, "short"]] as const) {
        needs = [{ resource: "parts", quantity, note: "declared demand" }, { resource: "missing", quantity: 1 }];
        const { projectEconomy, stockGap } = await economicEvaluation(layer);
        assert.deepEqual(projectEconomy?.requirements.map((row) =>
          [row.resource.resourceId, row.status, row.required, row.available]), [
          ["parts", expected, quantity, 3], ["missing", "unknown", undefined, undefined],
        ], label);
        assert.equal(stockGap, undefined);
        const context = await tool.handler({ operation: "context", moduleIds: ["economics"], inputRefs: [] }, TOOL_CONTEXT);
        assert.equal(context.status, "completed", context.content);
        assert.ok(context.content.includes(label === "within" ? "2 count required, 3 available, covered" : "4 count required, 3 available, short 1"));
      }
      for (needs of [[], undefined]) assert.equal((await economicEvaluation(layer)).projectEconomy, undefined);
      assert.equal(Object.hasOwn(state, "project"), false);
      assert.equal(reads, 6);
    }, {
      cognitiveStates: new Map([["economics", state]]),
      readActiveWorkspaceNeeds: async () => { reads++; return needs; },
    });
  });
  it("filters knowledge domains and wires memory, knowledge, world, spatial and cognitive providers", async () => {
    await withCognition(async (layer) => {
      assert.equal(layer.providers.length, 5);
      const memoryResource = layer.providers.find(
        (provider) => provider.kind === "memory"
      );
      assert.ok(memoryResource !== undefined);
      assert.equal(
        memoryResource.id,
        layer.memoryProvider.identity.providerId
      );
      assert.equal(memoryResource.scope, "general");
      assert.equal(
        memoryResource.version,
        layer.memoryProvider.identity.implementationVersion
      );
      const knowledgeResource = layer.providers.find(
        (provider) => provider.kind === "knowledge"
      );
      assert.ok(knowledgeResource !== undefined);
      assert.equal(
        knowledgeResource.id,
        layer.knowledgeProvider.identity.providerId
      );
      assert.equal(knowledgeResource.scope, "general");
      assert.equal(
        knowledgeResource.version,
        layer.knowledgeProvider.identity.implementationVersion
      );
      const spatial = layer.providers.find(
        (provider) => provider.kind === "spatial"
      );
      assert.ok(spatial !== undefined);
      const spatialResult = await spatial.query(
        { query: "overview" },
        {
          access: { sessionId: "session-1", principalKey: "agent-1" },
          generation: 0,
          requestId: "request-1",
          signal: new AbortController().signal,
          limits: DEFAULT_RESOURCE_QUERY_LIMITS,
        }
      );
      assert.ok(spatialResult.entries.length > 0);
      const empty = await layer.contextPorts.knowledge!.search({
        query: "anything",
      });
      assert.equal(empty.entries.length, 0);
      assert.equal(layer.contextPorts.memory !== undefined, true);
      const call = { scope: { type: "agent" as const, agentId: "agent-1" } };
      const visible = await layer.knowledgeProvider.discover(
        { domainId: "gridworld.mechanics" },
        call
      );
      assert.equal(Array.isArray(visible.items), true);
      const hidden = await layer.knowledgeProvider.discover(
        { domainId: "hidden.domain" },
        call
      );
      assert.equal(hidden.items.length, 0);
      assert.equal(hidden.diagnostics.issues[0]?.code, "domain_not_visible");
      const all = await layer.knowledgeProvider.discover({}, call);
      assert.equal(Array.isArray(all.items), true);
    });
  });

  it("returns empty knowledge for an empty domain allowlist", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-empty-"));
    const stores = await createDeploymentStores({ dataDir });
    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: {},
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    try {
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "p",
        partition: "shared",
        stores,
        host,
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "p" },
        world: WORLD,
        environment: environment(),
        knowledgeDomains: [],
        clock: () => 1_000,
      });
      assert.equal(layer.providers.length, 4);
      assert.deepEqual(
        layer.providers
          .filter(
            (provider) =>
              provider.kind === "memory" || provider.kind === "knowledge"
          )
          .map((provider) => provider.kind)
          .sort(),
        ["knowledge", "memory"]
      );
      const result = await layer.contextPorts.knowledge!.search({
        query: "anything",
      });
      assert.deepEqual(result.entries, []);
    } finally {
      await stores.close();
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  it("resolves memory evidence and reports unknown cognitive assets", async () => {
    await withCognition(async (layer) => {
      const stored = await layer.memoryProvider.store(
        {
          kind: "semantic",
          claim: "fact",
          category: "test",
          content: "a fact",
          scope: { type: "agent", agentId: "agent-1" },
          provenance: {
            kind: "direct_observation",
            recordedAt: 1_000,
          },
          occurredAt: 1_000,
          evidenceRefs: [],
        },
        { scope: { type: "agent", agentId: "agent-1" } }
      );
      const memoryEvidence = await layer.evidence.resolve({
        ref: stored.ref,
        sourceKind: "memory",
        relation: "supports",
      });
      assert.equal(memoryEvidence.resolution, "resolved");
      assert.equal(memoryEvidence.claimOrigin, "reported");
      const cognitive = await layer.evidence.resolve({
        ref: {
          providerId: "cognitive:json",
          resourceType: "learning-record",
          resourceId: "missing",
          revision: "1",
        },
        sourceKind: "cognitive-asset",
        relation: "supports",
      });
      assert.equal(cognitive.resolution, "unavailable");
      const missingMemory = await layer.evidence.resolve({
        ref: {
          providerId: layer.memoryProvider.identity.providerId,
          resourceType: "memory",
          resourceId: "missing",
          revision: "1",
        },
        sourceKind: "memory",
        relation: "supports",
      });
      assert.equal(missingMemory.resolution, "unavailable");
    });
  });

  it("resolves exact cognitive evidence without taking a store snapshot", async (t) => {
    let now = 10;
    const scope = { resourceScope: { type: "agent", agentId: "agent-1" } } as const;
    const restored = createInMemoryCognitiveAssetStore({ providerId: "cognitive:json", clock: () => now });
    restored.put({ type: "project", value: createProject({ id: "restored", title: "Old", scope, at: 1 }) });
    now = 20;
    const saved = restored.put({ type: "project", value: createProject({ id: "restored", title: "New", scope, at: 2 }) });
    now = 100;
    await withCognition(async (layer) => {
      const project = (at: number) => createProject({ id: "project-1", title: "Workshop", scope, at });
      const first = layer.cognitiveStore.put({ type: "project", value: project(1) });
      now = 200;
      const second = layer.cognitiveStore.put({ type: "project", value: project(2) });
      const other = layer.cognitiveStore.put({ type: "project", value: createProject({
        id: "private", title: "Private", scope: { resourceScope: { type: "agent", agentId: "other" } }, at: 1,
      }) });
      const snapshot = t.mock.method(layer.cognitiveStore, "snapshot");
      const indexedRead = t.mock.method(layer.cognitiveStore, "get");
      for (const [label, ref, resolution, recordedAt] of [
        ["restored later revision", saved, "resolved", 10],
        ["earliest stored revision", first, "resolved", 100],
        ["later revision keeps the first recording time", second, "resolved", 100],
        ["unknown revision", { ...first, revision: "absent" }, "unavailable", 200],
        ["outside the reader's scope", other, "unavailable", 200],
      ] as const) {
        const evidence = await layer.evidence.resolve({ ref, sourceKind: "cognitive-asset", relation: "supports" });
        assert.partialDeepStrictEqual(evidence, { ref, resolution, recordedAt }, label);
      }
      assert.equal(snapshot.mock.callCount(), 0);
      assert.ok(indexedRead.mock.calls.some(({ arguments: [ref, mode] }) =>
        mode === undefined && ref.resourceId === first.resourceId && ref.revision === first.revision));
    }, { clock: () => now, initialAssets: restored.snapshot() });
  });

  it("rejects an unsafe cognitive asset partition", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-invalid-"));
    const stores = await createDeploymentStores({ dataDir });
    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: {},
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    try {
      await assert.rejects(
        () =>
          createCognitionLayer({
            dataDir,
            profileId: "..",
            partition: "shared",
            stores,
            host,
            scope: { type: "agent", agentId: "agent-1" },
            memoryScope: { kind: "shared", profileId: "p" },
            world: WORLD,
            environment: environment(),
            clock: () => 1_000,
          }),
        /reserved/
      );
    } finally {
      await stores.close();
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  it("does not register World when the host has no observation stream", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-noobs-"));
    const stores = await createDeploymentStores({ dataDir });
    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: {},
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    const { subscribeObservations: _ignored, ...hostWithoutObservations } =
      host;
    try {
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "p",
        partition: "shared",
        stores,
        host: hostWithoutObservations,
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "p" },
        world: WORLD,
        environment: environment(),
        clock: () => 1_000,
      });
      assert.equal(layer.worldProvider, undefined);
      const absent = await economicEvaluation(layer, {
        stockTargets: [{ resourceId: "supply", reserve: 0 }],
        candidates: [{ id: "wait", label: "Wait" }],
      });
      assert.equal(absent.stockGap?.gaps[0]?.status, "unknown");
      assert.deepEqual(absent.opportunityCost?.candidates.map((candidate) => candidate.candidateId), ["wait"]);
      assert.equal(layer.providers.length, 3);
      assert.equal(
        layer.providers.filter(
          (provider) =>
            provider.kind === "memory" || provider.kind === "knowledge"
        ).length,
        2
      );
    } finally {
      await stores.close();
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  it("reports missing module state through the analysis port", async () => {
    await withCognition(async (layer, stores) => {
      void layer;
      const module = createGridworldAdapterModule();
      const host = await module.createHost({
        connection: {},
        dataDir: join(stores.dataDir, "adapter-2"),
        worldIdentity: WORLD,
        baseImplementations: { entries: [] },
      });
      const withoutStates = await createCognitionLayer({
        dataDir: stores.dataDir,
        profileId: "profile-2",
        partition: "shared",
        stores,
        host,
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-2" },
        world: WORLD,
        environment: environment(),
        clock: () => 1_000,
      });
      const analyze = withoutStates.tools.find(
        (tool) => tool.name === "cognitive__analyze"
      );
      assert.ok(analyze !== undefined);
      const result = await analyze.handler(
        {
          operation: "context",
          moduleIds: ["economics"],
          inputRefs: [],
          topic: "current resources",
        },
        TOOL_CONTEXT
      );
      assert.equal(result.status, "completed", result.content);
      assert.match(result.content, /state_not_supplied|unavailable|partial/);
    });
  });

  it("requires structured facility facts and reports omitted component evidence", async () => {
    const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
    const scope = { type: "agent", agentId: "agent-1" } as const;
    const base = {
      kind: "assertion", world, origin: "observed", observedAt: 1_000, recordedAt: 1_000,
      subject: { kind: "object", worldId: world.worldId, objectId: "depot",
        locationRef: { providerId: "gridworld", resourceType: "position", resourceId: "site" } },
      source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 1_000 }, evidenceRefs: [],
    } as const;
    const transient = ["VIEW.target_block", "self.pose", "inventory.slot.1", "world.support_block", "world.body_cell_block",
      "block.name", "block.material", "block.state"];
    await withCognition(async (layer) => {
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const request = { operation: "evaluate", moduleIds: ["environment"], subject: { kind: "project", projectId: "survey" } };
      const observations: WorldObservationInput[] = transient.map((name) => ({
        ...base, observationId: name, property: { namespace: "game", name },
        value: { type: "json", schemaId: "sensor", value: { name: "reading" } },
      }));
      observations.push({ ...base, observationId: "velocity", property: { namespace: "game", name: "motion.velocity" },
        value: { type: "json", schemaId: "kinematics", value: { x: 1 } } });
      observations.push({ ...base, observationId: "scalar", property: { namespace: "game", name: "label" },
        value: { type: "string", value: "depot" } });
      for (const [name, value] of [["empty", null], ["list", ["depot"]]] as const) {
        observations.push({ ...base, observationId: name, property: { namespace: "game", name },
          value: { type: "json", schemaId: "sensor", value } });
      }
      await layer.worldProvider!.ingest({ world, observations }, { scope });
      const empty = await tool.handler(request, TOOL_CONTEXT);
      assert.equal(empty.status, "completed", empty.content);
      const missing = JSON.parse(empty.content) as CognitiveAnalysisResult;
      assert.ok(missing.diagnostics.issues.some((issue) => issue.code === "state_not_supplied"));
      assert.deepEqual(missing.trace.retrievedRefs, []);
      for (const name of ["facility.contents", "facility.label", "facility.status"]) {
        await layer.worldProvider!.ingest({ world, observations: [{
          ...base, observationId: name, property: { namespace: "game", name },
          value: { type: "json", schemaId: "facility", value: { name: "depot" } },
        }] }, { scope });
      }
      const reply = await tool.handler(request, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.equal(body.operation, "evaluate");
      const domain = body.result.domainResults?.[0]?.result;
      assert.equal(domain?.kind, "environment");
      const structure = domain.value.structure!;
      assert.deepEqual(structure.components.map((row) => [row.name, row.evidence.length]), [["depot (depot)", 2]]);
      assert.equal(new Set(structure.evidence.map((ref) => ref.id)).size, 2);
      assert.ok(body.trace.retrievedRefs.every((ref) => ref.resourceId.includes("facility.")));
      assert.equal(body.diagnostics.truncated, true);
      assert.ok(body.diagnostics.issues.some((issue) => issue.code === "facility_components_truncated"));

      for (const [id, name, schemaId, value] of [
        ["scalar-counts", "motion.velocity", "kinematics", { x: 1, counts: 0 }],
        ["mixed-counts", "motion.velocity", "kinematics", { items: { a: 1, b: -1 } }],
        ["empty-slots", "object.reading", "neutral", { slots: [] }],
        ["empty-crate", "contents", "observation", { block: "crate", items: {} }],
        ["fixture", "room.fixture", "observation", { name: "fixture" }],
        ["station", "label", "game:station/v1", { name: "station" }],
        ["aggregate", "holdings.slot", "stack", { item: "ore", count: 3 }],
      ] as const) {
        await layer.worldProvider!.ingest({ world, observations: [{ ...base, observationId: id,
          subject: { ...base.subject, objectId: id }, property: { namespace: "game", name },
          value: { type: "json", schemaId, value },
        }] }, { scope });
      }
      const expanded = await tool.handler(request, TOOL_CONTEXT);
      assert.equal(expanded.status, "completed", expanded.content);
      const survey = JSON.parse(expanded.content) as CognitiveAnalysisResult;
      assert.equal(survey.operation, "evaluate");
      const facilities = survey.result.domainResults?.[0]?.result;
      assert.equal(facilities?.kind, "environment");
      assert.deepEqual(facilities.value.structure?.components.map((component) => component.id).sort(),
        ["obj:aggregate", "obj:depot", "obj:empty-crate", "obj:empty-slots", "obj:fixture", "obj:station"]);
    }, { cognitiveStates: new Map() });
  });

  it("uses cached world objects for economics and environment without querying object pages", async (t) => {
    const locationRef = { providerId: "gridworld", resourceType: "position", resourceId: "site" };
    const item = {
      ref: { providerId: "world:sqlite", resourceType: "world-state", resourceId: "depot-stock" },
      subject: { kind: "object", objectId: "depot", worldId: WORLD.worldId, locationRef },
      property: { namespace: "game", name: "container.contents" },
      state: { status: "known", origin: "observed", confidence: { kind: "qualitative", level: "high" }, assertions: [], evidenceRefs: [],
        freshness: { status: "current", verifiedAt: 1000 },
        value: { type: "json", schemaId: "container", value: { items: { supply: 4 } } } },
    } as const;
    await withCognition(async (layer) => {
      const read = t.mock.method(layer.worldProvider!, "getCurrent");
      const analyze = layer.tools.find((tool) => tool.name === "cognitive__analyze")!;
      for (const [moduleId, expected] of [["economics", "4 in observed storage"], ["environment", "depot"]] as const) {
        const result = await analyze.handler({ operation: "context", moduleIds: [moduleId] }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", moduleId);
        assert.ok(result.content.includes(expected), result.content);
      }
      assert.equal(read.mock.calls.filter(call => call.arguments[0].subjectKind === "object").length, 0);
    }, { cognitiveStates: new Map(), readObjectSnapshot: () => ({ items: [item], truncated: false }) });
  });

  it("reports a bounded world scan even when it finds no available stock before the last page", async () => {
    await withCognition(async (layer) => {
      const world = { worldId: WORLD.worldId, generation: WORLD.generation, adapterId: "gridworld" };
      const observations: Extract<WorldObservationInput, { kind: "assertion" }>[] = Array.from({ length: 513 }, (_, index) => ({
        kind: "assertion", world, observationId: `reading-${index}`,
        subject: { kind: "object", objectId: `station-${index}`, worldId: WORLD.worldId },
        property: { namespace: "game", name: "label" }, origin: "observed", observedAt: 1000, recordedAt: 1000,
        source: { kind: "direct_observation", recordedAt: 1000, sourceId: "gridworld" },
        value: { type: "string", value: "station" }, evidenceRefs: [],
      }));
      observations.push({
        ...observations[0]!, observationId: "last-depot",
        subject: { kind: "object", objectId: "zzz-depot", worldId: WORLD.worldId,
          locationRef: { providerId: "gridworld", resourceType: "position", resourceId: "site" } },
        property: { namespace: "game", name: "container.contents" },
        value: { type: "json", schemaId: "container", value: { items: {} } },
      });
      for (let start = 0; start < observations.length; start += 128) {
        await layer.worldProvider!.ingest({ world, observations: observations.slice(start, start + 128) }, {
          scope: { type: "agent", agentId: "agent-1" },
        });
      }
      const tool = layer.tools.find((entry) => entry.name === "cognitive__analyze")!;
      const response = await tool.handler({
        operation: "context", moduleIds: ["economics"], stockTargets: [{ resourceId: "supply", reserve: 3 }],
      }, TOOL_CONTEXT);
      assert.equal(response.status, "completed", response.content);
      const body = JSON.parse(response.content) as CognitiveAnalysisResult;
      assert.equal(body.status, "partial");
      assert.equal(body.diagnostics.truncated, true);
      assert.ok(body.diagnostics.issues.some((issue) => issue.code === "world_facts_truncated"));
      const survey = await tool.handler({ operation: "context", moduleIds: ["environment"] }, TOOL_CONTEXT);
      assert.equal(survey.status, "completed", survey.content);
      const environment = JSON.parse(survey.content) as CognitiveAnalysisResult;
      assert.equal(environment.diagnostics.truncated, true);
      assert.deepEqual(environment.diagnostics.issues.filter((issue) => issue.providerId === "environment")
        .map((issue) => issue.code).sort(), ["state_not_supplied", "world_facts_truncated"]);
      assert.match(body.result.findings[0]!.summary, /supply.*gap unknown/);
    }, { cognitiveStates: new Map(), maxLiveWorldPages: 8 });
  });

  it("runs an explicit analysis and reports missing trusted state", async () => {
    await withCognition(async (layer) => {
      const analyze = layer.tools.find(
        (tool) => tool.name === "cognitive__analyze"
      );
      assert.ok(analyze !== undefined);
      const ok = await analyze.handler(
        {
          operation: "context",
          moduleIds: ["economics", "environment"],
          inputRefs: [],
          topic: "current resources",
        },
        TOOL_CONTEXT
      );
      assert.equal(ok.status, "completed", ok.content);
      const missing = await analyze.handler(
        {
          operation: "context",
          moduleIds: ["unknown"],
          inputRefs: [],
          topic: "current resources",
        },
        TOOL_CONTEXT
      );
      assert.equal(missing.status, "failed");
      assert.equal(
        (missing.metadata as Record<string, unknown> | undefined)?.errorCode,
        "unsupported_operation"
      );
    });
  });

  it("prioritizes selfSubject on page 1 and degrades observed entity freshness by age", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-world-"));
    let now = 1_000;
    const stores = await createDeploymentStores({
      dataDir,
      clock: () => now,
    });
    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: { seed: 0, tokenCount: 1 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    try {
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "profile-world",
        partition: "shared",
        stores,
        host,
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-world" },
        world: WORLD,
        environment: environment(),
        selfSubject: { kind: "entity", id: "self" },
        clock: () => now,
      });
      assert.ok(layer.worldProvider !== undefined);
      await layer.worldProvider.ingest(
        {
          world: {
            worldId: WORLD.worldId,
            generation: WORLD.generation,
            adapterId: "gridworld",
            gameId: "gridworld",
          },
          observations: [
            {
              kind: "assertion",
              observationId: "obs-old-mob",
              world: {
                worldId: WORLD.worldId,
                generation: WORLD.generation,
                adapterId: "gridworld",
                gameId: "gridworld",
              },
              subject: {
                kind: "entity",
                worldId: WORLD.worldId,
                entityId: "entity:01",
              },
              property: { namespace: "gridworld", name: "position" },
              origin: "observed",
              observedAt: 1_000,
              recordedAt: 1_000,
              source: {
                kind: "direct_observation",
                recordedAt: 1_000,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: { type: "string", value: "(1, 2)" },
            },
            {
              kind: "assertion",
              observationId: "obs-landmark",
              world: {
                worldId: WORLD.worldId,
                generation: WORLD.generation,
                adapterId: "gridworld",
                gameId: "gridworld",
              },
              subject: {
                kind: "object",
                worldId: WORLD.worldId,
                objectId: "landmark:01",
              },
              property: { namespace: "gridworld", name: "marker" },
              origin: "observed",
              observedAt: 1_000,
              recordedAt: 1_000,
              source: {
                kind: "direct_observation",
                recordedAt: 1_000,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: { type: "string", value: "camp" },
            },
            {
              kind: "assertion",
              observationId: "obs-self",
              world: {
                worldId: WORLD.worldId,
                generation: WORLD.generation,
                adapterId: "gridworld",
                gameId: "gridworld",
              },
              subject: {
                kind: "entity",
                worldId: WORLD.worldId,
                entityId: "self",
              },
              property: { namespace: "gridworld", name: "position" },
              origin: "observed",
              observedAt: 1_000,
              recordedAt: 1_000,
              source: {
                kind: "direct_observation",
                recordedAt: 1_000,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: { type: "string", value: "(5, 5)" },
            },
          ],
        },
        { scope: { type: "agent", agentId: "agent-1" } }
      );

      const worldResource = layer.providers.find(
        (provider) => provider.kind === "worldState"
      );
      assert.ok(worldResource !== undefined && "getCurrentState" in worldResource);
      const callContext = {
        access: {
          sessionId: "ses_1",
          principalKey: "agent-1",
          binding: { adapterId: "gridworld", worldKey: WORLD.worldKey, executionBindingKey: "eb" },
          allowedSources: ["worldState"] as const,
          allowedProviderIds: [worldResource.id],
        },
        generation: 1,
        requestId: "req-1",
        signal: new AbortController().signal,
        limits: DEFAULT_RESOURCE_QUERY_LIMITS,
      };

      // At t = 1_000: self comes first and all facts are current.
      const fresh = await worldResource.getCurrentState({ query: "", limit: 10 }, callContext);
      assert.equal(fresh.entries[0]?.title, "entity self · gridworld:position");
      assert.equal(fresh.entries[0]?.freshness, "current");

      // After 90s: observed entity degrades to recent, static object stays current.
      now = 91_000;
      const mid = await worldResource.getCurrentState({ query: "", limit: 10 }, callContext);
      assert.equal(
        mid.entries.find((entry) => entry.title === "entity entity:01 · gridworld:position")?.freshness,
        "recent"
      );
      assert.equal(
        mid.entries.find((entry) => entry.title === "object landmark:01 · gridworld:marker")?.freshness,
        "current"
      );

      // After 73 min: observed entity becomes stale (P3 freshness unknown, stateStatus stale),
      // while static object remains current.
      now = 4_381_000;
      const old = await worldResource.getCurrentState({ query: "", limit: 10 }, callContext);
      const oldEntity = old.entries.find(
        (entry) => entry.title === "entity entity:01 · gridworld:position"
      );
      assert.equal(oldEntity?.metadata?.stateStatus, "stale");
      assert.equal(oldEntity?.freshness, "unknown");
      assert.equal(
        old.entries.find((entry) => entry.title === "object landmark:01 · gridworld:marker")?.freshness,
        "current"
      );
    } finally {
      await host.shutdown();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("derives live game-agnostic economic state from fresh observed facts and excludes stale or inferred facts without fabricating accessibility", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-econ-"));
    let now = 1_000;
    const stores = await createDeploymentStores({
      dataDir,
      clock: () => now,
    });
    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: { seed: 0, tokenCount: 1 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    try {
      const sharedHandles = createToolHandleStore();
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "profile-econ",
        partition: "shared",
        stores,
        host,
        selfSubject: { kind: "entity", id: "self" },
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-econ" },
        world: WORLD,
        environment: environment(),
        handles: sharedHandles,
        clock: () => now,
      });
      assert.ok(layer.worldProvider !== undefined);
      const analyze = layer.tools.find((tool) => tool.name === "cognitive__analyze");
      assert.ok(analyze !== undefined);

      // Empty world reports state_not_supplied honestly.
      const emptyRes = await analyze.handler(
        {
          operation: "context",
          moduleIds: ["economics"],
          inputRefs: [],
          topic: "holdings",
        },
        TOOL_CONTEXT
      );
      assert.equal(emptyRes.status, "completed");
      assert.match(emptyRes.content, /state_not_supplied/);

      // Ingest an early entity observation that will degrade to stale after 73 min.
      const worldRef = {
        worldId: WORLD.worldId,
        generation: WORLD.generation,
        adapterId: "gridworld",
        gameId: "gridworld",
      };
      await layer.worldProvider.ingest(
        {
          world: worldRef,
          cursor: "c0",
          observations: [
            {
              kind: "assertion",
              observationId: "obs-stale-inv",
              world: worldRef,
              subject: {
                kind: "entity",
                worldId: WORLD.worldId,
                entityId: "entity:stale",
              },
              property: { namespace: "game", name: "inventory" },
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: {
                kind: "direct_observation",
                recordedAt: now,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: {
                type: "json",
                schemaId: "inventory.v1",
                value: { items: [{ name: "stale_gem", count: 99 }] },
              },
            },
          ],
        },
        { scope: { type: "agent", agentId: "agent-1" } }
      );

      // Advance 73 min so entity:stale degrades to stale, then ingest fresh observed
      // and non-observed (inferred) facts.
      now = 4_381_000;
      await layer.worldProvider.ingest(
        {
          world: worldRef,
          cursor: "c1",
          observations: [
            {
              kind: "assertion",
              observationId: "obs-inv-arr",
              world: worldRef,
              subject: {
                kind: "entity",
                worldId: WORLD.worldId,
                entityId: "self",
              },
              property: { namespace: "game", name: "inventory" },
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: {
                kind: "direct_observation",
                recordedAt: now,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: {
                type: "json",
                schemaId: "inventory.v1",
                value: {
                  items: [
                    { name: "ore", count: 3 },
                    { name: "ore", count: 2 },
                    { resource: "fuel", amount: 8 },
                  ],
                },
              },
            },
            {
              kind: "assertion",
              observationId: "obs-stock-map",
              world: worldRef,
              subject: {
                kind: "object",
                worldId: WORLD.worldId,
                objectId: "depot-1",
              },
              property: { namespace: "game", name: "stock" },
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: {
                kind: "direct_observation",
                recordedAt: now,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: {
                type: "json",
                schemaId: "stock.v1",
                value: { alloy: 4 },
              },
            },
            {
              kind: "assertion",
              observationId: "obs-inferred-stock",
              world: worldRef,
              subject: {
                kind: "object",
                worldId: WORLD.worldId,
                objectId: "depot-2",
              },
              property: { namespace: "game", name: "stock" },
              origin: "inferred",
              assertedAt: now,
              recordedAt: now,
              source: {
                kind: "model_inference",
                recordedAt: now,
                sourceId: "agent",
              },
              evidenceRefs: [],
              value: {
                type: "json",
                schemaId: "stock.v1",
                value: { guessed_gold: 50 },
              },
            },
          ],
        },
        { scope: { type: "agent", agentId: "agent-1" } }
      );

      const liveRes = await analyze.handler(
        {
          operation: "context",
          moduleIds: ["economics"],
          inputRefs: [],
          topic: "holdings",
        },
        TOOL_CONTEXT
      );
      assert.equal(liveRes.status, "completed", liveRes.content);
      assert.doesNotMatch(liveRes.content, /state_not_supplied/);
      assert.match(liveRes.content, /ore/);
      assert.match(liveRes.content, /fuel/);
      assert.match(liveRes.content, /alloy/);
      assert.doesNotMatch(liveRes.content, /stale_gem/);
      assert.doesNotMatch(liveRes.content, /guessed_gold/);
      assert.doesNotMatch(liveRes.content, /"accessible"/);

      // Ingest a located container object fact and verify both live economics
      // and live environment modules consume it without hardcoding any game names.
      await layer.worldProvider.ingest(
        {
          world: worldRef,
          cursor: "c2",
          observations: [
            {
              kind: "assertion",
              observationId: "obs-located-depot",
              world: worldRef,
              subject: {
                kind: "object",
                worldId: WORLD.worldId,
                objectId: "game:block:12,64,-8",
                locationRef: {
                  providerId: "gridworld",
                  resourceType: "block_position",
                  resourceId: "game:block:12,64,-8",
                },
              },
              property: { namespace: "game", name: "container.contents" },
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: {
                kind: "direct_observation",
                recordedAt: now,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: {
                type: "json",
                schemaId: "container_contents.v1",
                value: {
                  block: "storage_crate",
                  items: { alloy: 6, crystal: 2 },
                  slots: [
                    { slot: 0, name: "alloy", count: 6 },
                    { slot: 1, name: "crystal", count: 2 },
                  ],
                },
              },
            },
          ],
        },
        { scope: { type: "agent", agentId: "agent-1" } }
      );

      const combinedRes = await analyze.handler(
        {
          operation: "context",
          moduleIds: ["economics", "environment"],
          inputRefs: [],
          topic: "facilities and stored stock",
        },
        TOOL_CONTEXT
      );
      assert.equal(combinedRes.status, "completed", combinedRes.content);
      assert.doesNotMatch(combinedRes.content, /state_not_supplied/);
      assert.match(combinedRes.content, /crystal: 2 in observed storage/);
      assert.match(combinedRes.content, /ore: 5 carried/);
      assert.match(combinedRes.content, /observed-facilities/);
      assert.match(combinedRes.content, /game%3Ablock%3A12%2C64%2C-8/);

      // Ingest a prior-session/stale-marked container fact (including an overlapping
      // resource `alloy` and a zero-count remembered resource `empty_slot`) and verify:
      // 1) remembered storage surfaces honestly without inflating fresh observed counts,
      // 2) remembered-only zero-count entries never emit fresh observed counts.
      await layer.worldProvider.ingest(
        {
          world: worldRef,
          cursor: "c3",
          observations: [
            {
              kind: "assertion",
              observationId: "obs-prior-furnace",
              world: worldRef,
              subject: {
                kind: "object",
                worldId: WORLD.worldId,
                objectId: "game:block:-10,60,4",
              },
              property: { namespace: "game", name: "container.contents" },
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: {
                kind: "direct_observation",
                recordedAt: now,
                sourceId: "gridworld",
              },
              evidenceRefs: [],
              value: {
                type: "json",
                schemaId: "container_contents.v1",
                value: {
                  block: "furnace",
                  stale: true,
                  fromPriorSession: true,
                  items: { raw_metal: 4, alloy: 3, empty_slot: 0 },
                },
              },
            },
          ],
        },
        { scope: { type: "agent", agentId: "agent-1" } }
      );

      const rememberedRes = await analyze.handler(
        {
          operation: "context",
          moduleIds: ["economics"],
          inputRefs: [],
          topic: "remembered storage holdings",
        },
        TOOL_CONTEXT
      );
      assert.equal(rememberedRes.status, "completed", rememberedRes.content);
      assert.doesNotMatch(rememberedRes.content, /state_not_supplied/);
      assert.match(
        rememberedRes.content,
        /raw_metal: 4 in remembered storage \(unverified\)/
      );
      assert.match(
        rememberedRes.content,
        /alloy: 10 in observed storage, 3 in remembered storage \(unverified\)/
      );
      assert.match(
        rememberedRes.content,
        /empty_slot: 0 in remembered storage \(unverified\)/
      );
      assert.doesNotMatch(rememberedRes.content, /empty_slot: 0 observed/);
      assert.doesNotMatch(rememberedRes.content, /stale_gem/);
      assert.doesNotMatch(rememberedRes.content, /"accessible"/);

      // Verify worldObservationReader resolves a live world-state observation ref
      // in learning__propose even when memory_records is empty (no chicken-and-egg deadlock),
      // and rejects an anchor mismatch cleanly.
      const worldSnapshot = await layer.worldProvider.getCurrent(
        { world: worldRef, limit: 16 },
        { scope: { type: "agent", agentId: "agent-1" } }
      );
      const depotFact = worldSnapshot.items.find(
        (item) => item.subject.kind === "object" && item.subject.objectId === "game:block:12,64,-8"
      );
      assert.ok(depotFact !== undefined);
      const propose = layer.tools.find((tool) => tool.name === "learning__propose");
      assert.ok(propose !== undefined);
      const proposed = await propose.handler(
        {
          input: {
            summary: "Remember storage crate location",
            claim: { kind: "fact", statement: "Storage crate holds crystal and alloy." },
            unresolved: [],
            target: {
              kind: "memory-write",
              memoryKind: "semantic",
              category: "storage",
              content: "Storage crate at (12,64,-8) held alloy and crystal.",
              occurredAt: now,
            },
          },
          evidence: [
            {
              ref: depotFact.ref,
              sourceKind: "observation",
              relation: "supports",
            },
          ],
        },
        TOOL_CONTEXT
      );
      assert.equal(proposed.status, "completed", proposed.content);
      const proposedBody = JSON.parse(proposed.content) as {
        approvable: boolean;
        recordRef: ReturnType<CognitionLayer["cognitiveStore"]["put"]>;
        evidence: Array<{ resolution: string; claimOrigin: string }>;
      };
      assert.equal(proposedBody.approvable, true);
      assert.equal(proposedBody.evidence[0]?.claimOrigin, "observed");
      assert.equal(proposedBody.evidence[0]?.resolution, "resolved");
      const privateRecord = await layer.evidence.resolve({
        ref: proposedBody.recordRef, sourceKind: "cognitive-asset", relation: "supports",
      });
      assert.equal(privateRecord.resolution, "resolved", "the owner can read its learning record as evidence");

      const mismatched = await propose.handler(
        {
          input: {
            summary: "Stale anchor check",
            claim: { kind: "fact", statement: "Anchor mismatch should stay unapprovable." },
            unresolved: [],
            target: {
              kind: "memory-write",
              memoryKind: "semantic",
              category: "storage",
              content: "Should not be approvable.",
              occurredAt: now,
            },
          },
          evidence: [
            {
              ref: { ...depotFact.ref, revision: "r_wrong" },
              sourceKind: "observation",
              relation: "supports",
            },
          ],
        },
        TOOL_CONTEXT
      );
      assert.equal(mismatched.status, "completed", mismatched.content);
      const mismatchedBody = JSON.parse(mismatched.content) as {
        approvable: boolean;
        evidence: Array<{ resolution: string }>;
      };
      assert.equal(mismatchedBody.approvable, false);
      assert.equal(mismatchedBody.evidence[0]?.resolution, "unavailable");

      // Verify memory__record persists directly to SQLite MemoryProvider, supports
      // cross-field category+content multi-token recall, and supports supersedes end-to-end.
      const recordMemory = layer.tools.find((tool) => tool.name === "memory__record");
      assert.ok(recordMemory !== undefined);
      const recorded = await recordMemory.handler(
        {
          kind: "semantic",
          claim: "interpretation",
          category: "economics",
          content: "Round trip to storage crate costs minimal supplies; batch haul alloy and crystal.",
          confidence: "medium",
        },
        TOOL_CONTEXT
      );
      assert.equal(recorded.status, "completed", recorded.content);
      const recordedBody = JSON.parse(recorded.content) as {
        ref: { providerId: string; resourceType: string; resourceId: string; revision?: string; contentHash?: string };
      };
      assert.equal(recordedBody.ref.resourceType, "memory");

      const superseded = await recordMemory.handler(
        {
          kind: "semantic",
          claim: "interpretation",
          category: "economics",
          content: "Updated haul note: batch haul alloy, crystal, and raw metal together.",
          confidence: "high",
          supersedes: recordedBody.ref,
        },
        TOOL_CONTEXT
      );
      assert.equal(superseded.status, "completed", superseded.content);

      assert.ok(layer.contextPorts.memory !== undefined);
      const recalled = await layer.contextPorts.memory.search({
        query: "economics batch haul",
        limit: 5,
      });
      assert.equal(recalled.entries.length, 1);
      assert.match(recalled.entries[0]?.content ?? "", /Updated haul note/);
      const oldAudit = await layer.memoryProvider.read(
        { ref: recordedBody.ref as never },
        { scope: { type: "agent", agentId: "agent-1" } }
      );
      assert.match(oldAudit?.record.content ?? "", /minimal supplies/);

      // Also verify end-to-end short handle supersede: resource__query(source:'memory') -> doc_N -> memory__record(supersedes:'doc_N')
      const resourceService = createResourceService({
        access: {
          sessionId: TOOL_CONTEXT.sessionId,
          principalKey: "profile-econ",
          binding: {
            adapterId: "gridworld",
            worldKey: WORLD.worldKey,
            executionBindingKey: "ebk-1",
          },
        },
        view: () => ({
          generation: 1,
          providers: layer.providers,
          info: {
            generation: 1,
            sessionId: TOOL_CONTEXT.sessionId,
            providerIds: layer.providers.map((p) => p.id),
            toolNames: ["resource__query", "resource__read"],
            catalogRevision: "1",
          },
        }),
        limits: DEFAULT_RESOURCE_QUERY_LIMITS,
        clock: () => now + 60_000,
      });
      const resTools = createResourceTools({
        service: resourceService,
        handles: sharedHandles,
        clock: () => now + 60_000,
      });
      const queryTool = resTools.find((t) => t.name === "resource__query")!;
      const qBefore = await queryTool.handler(
        { source: "memory", query: "Updated haul note" },
        TOOL_CONTEXT,
      );
      assert.equal(qBefore.status, "completed", qBefore.content);
      const qBeforeBody = JSON.parse(qBefore.content) as {
        entries: Array<{ ref?: string; age?: string }>;
      };
      assert.equal(qBeforeBody.entries.length, 1);
      assert.match(qBeforeBody.entries[0]?.ref ?? "", /^doc_/);
      assert.equal(qBeforeBody.entries[0]?.age, "1m ago");

      const third = await recordMemory.handler(
        {
          kind: "semantic",
          claim: "fact",
          category: "economics",
          content: "Final verified haul note: storage crate relocated indoors.",
          volatility: "durable",
          supersedes: qBeforeBody.entries[0]!.ref,
        },
        TOOL_CONTEXT,
      );
      assert.equal(third.status, "completed", third.content);

      const qAfter = await queryTool.handler(
        { source: "memory", query: "haul note" },
        TOOL_CONTEXT,
      );
      const qAfterBody = JSON.parse(qAfter.content) as {
        entries: Array<{ content: string }>;
      };
      assert.equal(qAfterBody.entries.length, 1);
      assert.match(qAfterBody.entries[0]?.content ?? "", /relocated indoors/);
    } finally {
      await host.shutdown();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("honors offlineSince in deriveLiveEconomicState and worldObservationReader and supports session-scoped memory__record", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-offline-"));
    let now = 10_000;
    let offlineSince: number | undefined;
    const stores = await createDeploymentStores({ dataDir, clock: () => now });
    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: { seed: 0, tokenCount: 1 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    try {
      const sessionScope = { type: "session" as const, sessionId: "session-1" };
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "profile-offline",
        partition: "shared",
        stores,
        host,
        scope: sessionScope,
        memoryScope: { kind: "shared", profileId: "profile-offline" },
        world: WORLD,
        environment: environment(),
        offlineSince: () => offlineSince,
        clock: () => now,
      });
      assert.ok(layer.worldProvider !== undefined);
      const worldRef = {
        worldId: WORLD.worldId,
        generation: WORLD.generation,
        adapterId: "gridworld",
        gameId: "gridworld",
      };
      await layer.worldProvider.ingest(
        {
          world: worldRef,
          cursor: "c0",
          observations: [
            {
              kind: "assertion",
              observationId: "obs-pre-offline-entity",
              world: worldRef,
              subject: { kind: "entity", worldId: WORLD.worldId, entityId: "self" },
              property: { namespace: "game", name: "inventory" },
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: { kind: "direct_observation", recordedAt: now, sourceId: "gridworld" },
              evidenceRefs: [],
              value: { type: "json", schemaId: "inv.v1", value: { items: [{ name: "torch", count: 5 }] } },
            },
            {
              kind: "assertion",
              observationId: "obs-pre-offline-chest",
              world: worldRef,
              subject: { kind: "object", worldId: WORLD.worldId, objectId: "chest-1" },
              property: { namespace: "game", name: "container.contents" },
              origin: "observed",
              observedAt: now,
              recordedAt: now,
              source: { kind: "direct_observation", recordedAt: now, sourceId: "gridworld" },
              evidenceRefs: [],
              value: { type: "json", schemaId: "box.v1", value: { items: { coal: 12 } } },
            },
          ],
        },
        { scope: sessionScope }
      );

      // Simulate an offline boundary after the observation: pre-offline entity fact is excluded,
      // pre-offline container fact becomes remembered/unverified, and worldObservationReader reports stale.
      now = 20_000;
      offlineSince = 15_000;

      const analyze = layer.tools.find((tool) => tool.name === "cognitive__analyze");
      assert.ok(analyze !== undefined);
      const econRes = await analyze.handler(
        { operation: "context", moduleIds: ["economics"], inputRefs: [], topic: "post-offline" },
        TOOL_CONTEXT
      );
      assert.equal(econRes.status, "completed", econRes.content);
      assert.doesNotMatch(econRes.content, /torch/);
      assert.match(econRes.content, /coal: 12 in remembered storage \(unverified\)/);

      const snapshot = await layer.worldProvider.getCurrent(
        { world: worldRef, limit: 8 },
        { scope: sessionScope }
      );
      const chestFact = snapshot.items.find((item) => item.subject.kind === "object");
      assert.ok(chestFact !== undefined);
      const resolvedEvidence = await layer.evidence.resolve({
        ref: chestFact.ref,
        sourceKind: "observation",
        relation: "supports",
      });
      assert.equal(resolvedEvidence.resolution, "stale");

      // Session-scoped memory__record succeeds for matching sessionId and denies mismatched sessionId.
      const recordMemory = layer.tools.find((tool) => tool.name === "memory__record");
      assert.ok(recordMemory !== undefined);
      const okWrite = await recordMemory.handler(
        { kind: "experience", claim: "fact", category: "route", content: "Session scoped write works." },
        TOOL_CONTEXT
      );
      assert.equal(okWrite.status, "completed", okWrite.content);
      const deniedWrite = await recordMemory.handler(
        { kind: "experience", claim: "fact", category: "route", content: "Wrong session denied." },
        { ...TOOL_CONTEXT, sessionId: "session-other" }
      );
      assert.equal(deniedWrite.status, "failed");
      assert.equal(deniedWrite.metadata?.errorCode, "memory_access_denied");
    } finally {
      await host.shutdown();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("uses padded live blueprint observations with or without spatial memory", async () => {
    const cells = [
      { x: 2, y: 0, z: 7, expect: "empty" },
      { x: 3, y: 0, z: 7, expect: "cell.solid" },
      { x: 4, y: 0, z: 7, expect: "cell.solid" },
      { x: 5, y: 0, z: 6, expect: "panel" },
      { x: 4, y: 0, z: 6, expect: "empty" },
    ];
    for (const [useSpatialMemory, matched, unobserved] of [[false, 2, 3], [true, 5, 0]] as const) {
      let reads = 0;
      await withCognition(async (layer) => {
        const plan = layer.tools.find((tool) => tool.name === "blueprint__plan")!;
        const blueprintId = "live-region";
        const saved = await plan.handler({ operation: "define", blueprintId, title: "Live region", cells, observed: [] }, TOOL_CONTEXT);
        assert.equal(saved.status, "completed", saved.content);
        assert.equal(reads, 0);
        const result = await plan.handler({ operation: "reconcile", blueprintId }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        assert.deepEqual(JSON.parse(result.content).counts, { total: 5, matched, missing: 0, misplaced: 0, unobserved });
        assert.equal(reads, 1);
      }, {
        useSpatialMemory,
        async observeSpatialRegion(bounds, signal) {
          reads++;
          assert.deepEqual(bounds, { min: { x: 0, y: -3, z: 4 }, max: { x: 7, y: 1, z: 9 } });
          assert.equal(signal, TOOL_CONTEXT.signal);
          return [
            { ...cells[0]!, status: "observed", actual: null, empty: true },
            { ...cells[1]!, status: "occluded", actual: null, empty: false },
            { ...cells[2]!, status: "observed", actual: null, empty: false },
            { ...cells[3]!, status: "observed", actual: "panel", empty: false },
          ];
        },
      });
    }
  });

  it("uses spatial memory for patrol cells omitted by the live reader", async (t) => {
    const cell = { x: 4, y: 0, z: 6, expect: "panel" };
    const observed = { ...cell, status: "observed", actual: "panel", empty: false };
    for (const [label, live, expectedAlerts] of [
      ["omitted cell retains the recorded hole", [], 1],
      ["explicit occlusion suppresses the recorded hole", [{ ...observed, status: "occluded", actual: null }], 0],
      ["live occupancy with redacted material overrides the recorded hole", [{ ...observed, actual: null }], 0],
    ] as const) {
      await t.test(label, async () => withCognition(async (layer) => {
        const plan = layer.tools.find((tool) => tool.name === "blueprint__plan")!;
        const result = await plan.handler({
          operation: "define", blueprintId: "patrol-panel", title: "Panel", cells: [cell], observed: [observed],
        }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        const alerts = await layer.patrolCompletedBlueprints({ signal: TOOL_CONTEXT.signal });
        assert.equal(alerts.length, expectedAlerts);
        if (expectedAlerts > 0) {
          assert.partialDeepStrictEqual(alerts[0], {
            blueprintId: "patrol-panel", breachedSolidCount: 1, missingByMaterial: { panel: 1 },
            sampleCoords: [{ x: 4, y: 0, z: 6 }],
          });
        }
      }, { async observeSpatialRegion() { return live; } }));
    }
  });

  it("verifies legacy spaces and reports terrain with hysteresis and proximity", async () => {
    const cells = Array.from({ length: 25 }, (_, i) => ({ x: i % 5, y: 0, z: Math.floor(i / 5), expect: "panel" }));
    const observed = (x: number, y: number, z: number, actual: string) =>
      ({ x, y, z, status: "observed", actual, empty: actual === "empty" });
    const intact = cells.map(({ x, y, z }) => observed(x, y, z, "panel"));
    const reads: unknown[] = [];
    let spaceId: string | undefined;
    let switchOnRead = false;
    let pillars = 1;
    let floating = 0;
    await withCognition(async (layer, stores) => {
      const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
      const analyze = layer.tools.find(({ name }) => name === "cognitive__analyze")!;
      const callPlan = async (args: Record<string, unknown>) => {
        const reply = await plan.handler(args, TOOL_CONTEXT);
        assert.equal(reply.status, "completed", reply.content);
      };
      const readLegacy = () => createDirectorySpatialBlueprintStore(
        join(stores.dataDir, "profiles", "profile-1", "cognitive", "shared", "blueprints")
      ).get("legacy");
      for (const [blueprintId, space, offset] of [["legacy", undefined, 30], ["facility", "space-a", 0]] as const) {
        spaceId = space;
        await callPlan({
          operation: "define", blueprintId, title: "Hall",
          cells: cells.map((cell) => ({ ...cell, x: cell.x + offset })),
          observed: intact.map((cell) => ({ ...cell, x: cell.x + offset })),
        });
      }
      const patrol = () => layer.patrolCompletedBlueprints({ force: true });
      spaceId = "space-b";
      assert.deepEqual(await patrol(), []);
      const legacyBounds = { min: { x: 23, y: -5, z: -7 }, max: { x: 41, y: 2, z: 11 } };
      assert.deepEqual(reads.splice(0), [legacyBounds], "only the legacy record needs a probe");
      const unverified = await readLegacy();
      assert.equal(unverified?.status, "completed");
      assert.equal(unverified.spaceId, undefined);
      spaceId = "space-a";
      switchOnRead = true;
      await patrol();
      assert.deepEqual(reads, [], "space changed between patrol selection and observation");
      switchOnRead = false;
      spaceId = "space-a";
      await patrol();
      assert.deepEqual(reads.splice(0), [
        { min: { x: -7, y: -5, z: -7 }, max: { x: 11, y: 2, z: 11 } },
        legacyBounds,
      ]);
      assert.partialDeepStrictEqual(await readLegacy(), { spaceId: "space-a", status: "completed" });
      assert.deepEqual(layer.readFacilityApronReports(), [], "one pillar cannot activate a report");

      floating = 1;
      await patrol();
      assert.partialDeepStrictEqual(layer.readFacilityApronReports(), [{
        blueprintId: "facility", spaceId: "space-a", pitCount: 0, pillarCount: 1, floatingRemnantCount: 1,
        detectedAt: 1_000,
        pillarSampleCoords: [{ x: 5, y: 2, z: 1, material: "panel" }],
        floatingSampleCoords: [{ x: 5, y: 2, z: 3, material: "frame" }],
      }]);
      for (const [label, filter, count] of [
        ["edge of range", { spaceId, actorPosition: { x: 24, y: -8, z: 4 } }, 1],
        ["diagonal out of range", { actorPosition: { x: 24, y: 0, z: 5 } }, 0],
        ["below range", { actorPosition: { x: 0, y: -9, z: 0 } }, 0],
        ["other space", { spaceId: "space-b" }, 0],
      ] as const) assert.equal(layer.readFacilityApronReports(filter).length, count, label);

      const readEnvironment = () => analyze.handler({ operation: "context", moduleIds: ["environment"] }, TOOL_CONTEXT);
      const survey = await readEnvironment();
      assert.equal(survey.status, "completed", survey.content);
      assert.match(survey.content, /facility\.improvement\.suggested/);
      assert.match(survey.content, /1 floating remnant/);
      assert.doesNotMatch(survey.content, /facility\.operational\.degraded|facility\.maintenance\.repair-required/);
      spaceId = "space-b";
      reads.length = 0;
      await patrol();
      assert.deepEqual(reads, [], "both verified records are now skipped in space-b");
      assert.doesNotMatch((await readEnvironment()).content, /facility\.improvement\.suggested/);
      assert.equal(layer.readFacilityApronReports().length, 1);

      spaceId = "space-a";
      for (const [label, pillarCount, floatingCount, active] of [
        ["one floating remnant retains the report", 0, 1, true],
        ["no remnants clears the report", 0, 0, false],
        ["one floating remnant cannot activate a report", 0, 1, false],
        ["two floating remnants activate the report", 0, 2, true],
      ] as const) {
        pillars = pillarCount;
        floating = floatingCount;
        await patrol();
        const report = layer.readFacilityApronReports()[0];
        assert.equal(report !== undefined, active, label);
        if (active) assert.equal(report?.floatingRemnantCount, floatingCount, label);
      }
      await callPlan({ operation: "abandon", blueprintId: "facility", reason: "retired" });
      assert.deepEqual(layer.readFacilityApronReports(), []);
    }, {
      bootSpaceId: "space-a",
      resolveSpaceId: () => {
        if (switchOnRead) {
          switchOnRead = false;
          spaceId = "space-b";
          return "space-a";
        }
        return spaceId;
      },
      async observeSpatialRegion(bounds) {
        reads.push(bounds);
        if (bounds.min.x > 0) return intact.map(({ x, y, z }) =>
          observed(x + 30, y, z, spaceId === "space-a" ? "panel" : "empty"));
        const terrain = [1, 3].flatMap((z, i) => i >= pillars + floating ? [] : [
          observed(5, 0, z, "panel"),
          observed(5, 1, z, i < pillars ? "panel" : "empty"),
          observed(5, 2, z, i < pillars ? "panel" : "frame"),
          observed(6, 0, z, "panel"), observed(6, 1, z, "empty"),
          ...[z - 1, z + 1].flatMap((side) => [observed(5, 0, side, "panel"), observed(5, 1, side, "empty")]),
        ]);
        return [...intact, ...terrain];
      },
    });
  });

  it("excludes domain fluids from apron reports and read-only apron batches while retaining dry pits", async () => {
    const cells = Array.from({ length: 25 }, (_, i) => ({ x: i % 5, y: 0, z: Math.floor(i / 5), expect: "stone" }));
    const observed = (x: number, y: number, z: number, actual: string) =>
      ({ x, y, z, status: "observed", actual, empty: actual === "empty" });
    const coord = ({ x, y, z }: SpatialCellCoord) => [x, y, z];
    const intact = cells.map(({ x, y, z, expect }) => observed(x, y, z, expect));
    let terrain = intact;
    await withCognition(async (layer, stores) => {
      const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
      const readStored = () => createDirectorySpatialBlueprintStore(
        join(stores.dataDir, "profiles", "profile-1", "cognitive", "shared", "blueprints"),
      ).list();
      const before = await readStored();
      for (const [label, west, east, dryXs] of [
        ["two fluid basins", "fluid_a", "fluid_b", []],
        ["dry east pit", "fluid_a", "empty", [5, 6]],
        ["dry west pit", "empty", "fluid_b", [-2, -1]],
      ] as const) {
        terrain = [
          ...intact,
          ...[-3, -2, -1, 5, 6, 7].flatMap(x => [0, 1, 2, 3].flatMap(z =>
            x !== -3 && x !== 7 && (z === 1 || z === 2)
              ? [observed(x, -3, z, "soil"), observed(x, -2, z, x < 0 ? west : east),
                observed(x, -1, z, "empty"), observed(x, 0, z, "empty")]
              : [observed(x, 0, z, "soil"), observed(x, 1, z, "empty")],
          )),
        ];
        await layer.patrolCompletedBlueprints({ force: true });
        const reports = layer.readFacilityApronReports();
        assert.deepEqual(reports.map(({ pitCount }) => pitCount), dryXs.length ? [4] : [], label);
        const columns = dryXs.flatMap(x => [1, 2].map(z => ({ x, z })));
        assert.deepEqual(reports.flatMap(report => report.pitSampleCoords.map(coord)).sort(),
          columns.map(({ x, z }) => [x, -3, z]).sort(), label);
        const result = await plan.handler({ operation: "apron_batch", blueprintId: "hall", maxCells: 16 }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        const { batch } = JSON.parse(result.content) as { batch: SpatialCellCoord[] };
        assert.deepEqual(batch.map(coord).sort(),
          columns.flatMap(({ x, z }) => [[x, -2, z], [x, -1, z], [x, 0, z]]).sort(), label);
        assert.deepEqual(await readStored(), before, label);
      }
    }, {
      useSpatialMemory: false, observeSpatialRegion: async () => terrain,
      initialBlueprints: [{ blueprintId: "hall", title: "Hall", revision: 1, status: "completed", updatedAt: 1,
        cells, ...buildBlueprintMetadata(cells) }],
      blueprintDesigner: {
        modelName: "architect", model: { id: "architect", async generate() { assert.fail("Unexpected design request"); } },
        domainSpec: { domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Test geometry.",
          fluidLabels: ["fluid_a", "fluid_b"] },
      },
    });
  });

  it("projects the nearby apron patch by horizontal distance while preserving the stored default", async () => {
    const cells = Array.from({ length: 24 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const terrain = [0, 19].flatMap((start) => [-1, 0, 1, 2].flatMap((dx) => [-2, -1, 0].flatMap((z) => {
      const x = start + dx;
      const y = z === -1 && (dx === 0 || dx === 1) ? -3 : 0;
      return [{ x, y, z, actual: "panel", empty: false, status: "observed" },
        { x, y: y + 1, z, actual: "empty", empty: true, status: "observed" }];
    })));
    await withCognition(async (layer) => {
      await layer.patrolCompletedBlueprints({ force: true });
      const read = layer.readFacilityApronReports;
      const [report] = read();
      assert.deepEqual(report?.patches?.map(({ bounds }) => bounds.min.x), [-1, 18]);
      for (const [label, x, expectedMin] of [
        ["near the first patch", 0, -1], ["inside the second patch", 19, 18],
        ["ten cells from the second patch", 31, 18], ["beyond ten cells", 31.01, -1],
        ["equal distances retain seed order", 10, -1],
      ] as const) {
        assert.equal(read({ actorPosition: { x, y: 7, z: -1 } })[0]?.priorityPatch?.bounds.min.x, expectedMin, label);
      }
      assert.equal(read()[0]?.priorityPatch?.bounds.min.x, -1);
    }, {
      useSpatialMemory: false, initialBlueprints: [{ blueprintId: "terrace", revision: 1, title: "Terrace", status: "completed",
        cells, ...buildBlueprintMetadata(cells), updatedAt: 1 }], observeSpatialRegion: async () => terrain,
    });
  });

  it("ranks nearby apron reports by the closer of the facility and its selected patch", async () => {
    const facilities = [["gallery-west", 0], ["hall-east", 18]] as const;
    const initialBlueprints = facilities.map(([blueprintId, offset]) => {
      const cells = Array.from({ length: 25 }, (_, i) => ({ x: offset + i % 5, y: 0, z: Math.floor(i / 5), expect: "stone" }));
      return { blueprintId, title: blueprintId, revision: 1, status: "completed" as const, updatedAt: 1,
        cells, ...buildBlueprintMetadata(cells) };
    });
    const observed = (x: number, y: number, z: number, actual: string) =>
      ({ x, y, z, status: "observed", actual, empty: actual === "empty" });
    const terrain = [
      ...initialBlueprints.flatMap(({ cells }) => cells.map(({ x, y, z, expect }) => observed(x, y, z, expect))),
      ...[-3, -2, -1, 7, 8, 9, 10].flatMap(x => [0, 1, 2, 3].flatMap(z => {
        const floor = [-2, -1, 8, 9].includes(x) && (z === 1 || z === 2) ? -3 : 0;
        return [observed(x, floor, z, "soil"), observed(x, floor + 1, z, "empty")];
      })),
      ...[1, 3].flatMap(z => [observed(23, 0, z, "soil"), observed(23, 1, z, "empty"), observed(23, 2, z, "frame")]),
    ];
    await withCognition(async (layer) => {
      await layer.patrolCompletedBlueprints({ force: true });
      for (const [label, actorPosition, ids] of [
        ["insertion order", undefined, ["gallery-west", "hall-east"]],
        ["closer selected patch beats closer facility", { x: 13, y: 0, z: 2 }, ["gallery-west", "hall-east"]],
        ["equal proximity favors closer facility", { x: 14, y: 0, z: 2 }, ["hall-east", "gallery-west"]],
        ["equal facility and patch scores preserve order", { x: 11, y: 0, z: 15 }, ["gallery-west", "hall-east"]],
        ["unfiltered order after a projected read", undefined, ["gallery-west", "hall-east"]],
      ] as const) {
        const reports = layer.readFacilityApronReports(actorPosition && { actorPosition });
        assert.deepEqual(reports.map(({ blueprintId }) => blueprintId), ids, label);
      }
    }, { useSpatialMemory: false, initialBlueprints, observeSpatialRegion: async () => terrain });
  });

  it("consumes the integrity evidence once per completed blueprint patrol", async () => {
    const cells = [{ x: 0, y: 0, z: 0, expect: "panel" }];
    const record = {
      blueprintId: "panel", title: "Panel", status: "completed", revision: 1,
      updatedAt: 1, cells, ...buildBlueprintMetadata(cells),
    } as const;
    let occupancyReads = 0;
    await withCognition(async (layer) => {
      assert.deepEqual(await layer.patrolCompletedBlueprints({ force: true }), []);
      assert.equal(occupancyReads, 1, "the neighboring cell supplies occupancy to one integrity audit");
      assert.deepEqual(layer.readActiveBlueprints(), [record]);
    }, {
      initialBlueprints: [record], useSpatialMemory: false,
      observeSpatialRegion: async () => [
        { x: 0, y: 0, z: 0, status: "observed", actual: "panel", empty: false },
        { x: 1, y: 0, z: 0, status: "observed", actual: "terrain", get empty() { occupancyReads++; return false; } },
      ],
    });
  });

  it("distinguishes harvested crops from structural losses on completed plots", async (t) => {
    const cells = Array.from({ length: 4 }, (_, x) => [
      { x, y: 0, z: 0, expect: "bed" }, { x, y: 1, z: 0, expect: "grain" },
      { x, y: 0, z: 1, expect: "fluid" }, { x, y: 0, z: 2, expect: "wall" },
    ]).flat();
    const plot = { blueprintId: "plot", title: "Plot", status: "completed", revision: 1, updatedAt: 1,
      cells, ...buildBlueprintMetadata(cells) } as const;
    for (const [label, missing] of [
      ["harvest alone", undefined], ["missing substrate", "bed"], ["lost irrigation", "fluid"], ["missing wall", "wall"],
    ] as const) await t.test(label, async () => {
      await withCognition(async (layer) => {
        const alerts = await layer.patrolCompletedBlueprints({ force: true });
        if (missing === undefined) {
          assert.deepEqual(alerts, []);
          assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{ blueprintId: "plot", status: "completed" }]);
          assert.partialDeepStrictEqual(layer.readBlueprintCultivationReports(), [{
            blueprintId: "plot", bareCount: 4, matureCount: 0, minorMissingCount: 0,
          }]);
        } else {
          assert.partialDeepStrictEqual(alerts, [{
            blueprintId: "plot", baselineSolidCount: 12, breachedSolidCount: 4, missingByMaterial: { [missing]: 4 },
          }]);
          assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{ blueprintId: "plot", status: "in_progress" }]);
        }
      }, {
        initialBlueprints: [plot], useSpatialMemory: false,
        blueprintDesigner: { ...plotDesigner, domainSpec: { ...plotDesigner.domainSpec, fluidLabels: ["fluid"] } },
        observeSpatialRegion: async () => cells.map(({ x, y, z, expect }) => {
          const empty = expect === "grain" || expect === missing;
          return { x, y, z, status: "observed", actual: empty ? "empty" : expect, empty };
        }),
      });
    });
  });

  it("tracks observed plot maintenance while a completed blueprint remains intact enough", async () => {
    const cells = Array.from({ length: 195 }, (_, i) => ({
      x: i % 15, y: 0, z: Math.floor(i / 15), expect: i < 4 || i === 10 ? "bed" : "post",
    }));
    const blueprint = {
      blueprintId: "plot", title: "Cultivation plot", status: "completed", revision: 1,
      updatedAt: 1, spaceId: "space-a", cells, ...buildBlueprintMetadata(cells),
    } as const;
    let spaceId = "space-a";
    let harvested = true;
    let hasObservations = true;
    let missing = 1;
    let regionReads = 0;
    await withCognition(async (layer) => {
      const patrol = () => layer.patrolCompletedBlueprints({ force: true });
      const readPlot = layer.readBlueprintCultivationReports;
      const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
      const callPlan = async (operation: string) => {
        const result = await plan.handler({ operation, blueprintId: "plot" }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
      };
      const analyze = layer.tools.find(({ name }) => name === "cognitive__analyze")!;
      const readEnvironment = () => analyze.handler({ operation: "context", moduleIds: ["environment"] }, TOOL_CONTEXT);
      const actorPosition = { x: 10.5, y: 1, z: 0.5 };

      assert.deepEqual(await patrol(), []);
      assert.deepEqual(layer.readActiveBlueprints(), [blueprint]);
      assert.deepEqual(readPlot({ spaceId, actorPosition }), [{
        blueprintId: "plot", title: "Cultivation plot", bounds: blueprint.bounds, spaceId,
        substrateTotal: 5, observedSubstrateCount: 5, bareCount: 2, bareSubstrateLabel: "bed", plantableItems: ["kernel"],
        bareSampleCoords: [{ x: 10, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }], reachableBareCount: 1,
        matureCount: 1, matureByCrop: { grain: 1 }, growingCount: 1, unverifiedStageCount: 1,
        minorMissingCount: 1, minorMissingCells: [{ x: 14, y: 0, z: 12, expect: "post" }],
        detectedAt: 1_000,
      }]);
      assert.partialDeepStrictEqual(readPlot(), [{
        reachableBareCount: 0, bareSampleCoords: [{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }],
      }]);
      for (const [x, reachableBareCount] of [[14.6, 1], [14.8, 0]]) {
        assert.partialDeepStrictEqual(readPlot({ actorPosition: { x, y: 1, z: 0.5 } }), [{ reachableBareCount }]);
      }
      for (const [label, filter, expected] of [
        ["at both limits", { actorPosition: { x: 38, y: 10, z: 0 } }, 1],
        ["diagonal beyond horizontal range", { actorPosition: { x: 38, y: 0, z: -1 } }, 0],
        ["above vertical range", { actorPosition: { x: 0, y: 11, z: 0 } }, 0],
        ["other space", { spaceId: "space-b" }, 0],
      ] as const) assert.equal(readPlot(filter).length, expected, label);
      const environment = await readEnvironment();
      assert.equal(environment.status, "completed", environment.content);
      assert.match(environment.content, /facility.improvement.suggested/);
      assert.match(environment.content, /2 bare substrate cells, 1 minor missing solid cell/);

      for (const [label, isHarvested, expected] of [
        ["bare substrate", true, { bareCount: 2, matureCount: 1, plantableItems: ["kernel"] }],
        ["all substrate occupied", false, { bareCount: 0, matureCount: 0, plantableItems: [] }],
      ] as const) {
        harvested = isHarvested;
        await patrol();
        const plots = readPlot().map(({ bareCount, matureCount, plantableItems, minorMissingCount }) =>
          ({ bareCount, matureCount, plantableItems, minorMissingCount }));
        assert.deepEqual(plots, [{ ...expected, minorMissingCount: 1 }], label);
        assert.deepEqual(layer.readActiveBlueprints(), [blueprint], label);
      }
      missing = 0;
      await patrol();
      assert.deepEqual(readPlot(), [], "growing crops and intact solids clear the report");

      harvested = true;
      await patrol();
      assert.equal(readPlot().length, 1);
      hasObservations = false;
      await patrol();
      assert.deepEqual(readPlot(), [], "a patrol without observations clears the factual report");
      hasObservations = true;
      await patrol();
      assert.equal(readPlot().length, 1);
      spaceId = "space-b";
      await patrol();
      assert.deepEqual(readPlot(), [], "switching spaces clears the report");
      assert.doesNotMatch((await readEnvironment()).content, /facility.improvement.suggested/);
      spaceId = "space-a";
      await patrol();
      assert.equal(readPlot().length, 1);

      await callPlan("complete");
      assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{ revision: 2, status: "completed" }]);
      assert.deepEqual(readPlot(), [], "a new revision invalidates the previous report");
      await patrol();
      assert.equal(readPlot().length, 1);
      missing = 12;
      const beforeReopening = regionReads;
      assert.partialDeepStrictEqual(await patrol(), [{ blueprintId: "plot", breachedSolidCount: 12 }]);
      assert.equal(regionReads - beforeReopening, 1, "a plot that reopens is read once on that tick");
      assert.deepEqual(readPlot(), [], "reopening clears the report");
      assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{ blueprintId: "plot", status: "in_progress" }]);
      await patrol();
      assert.partialDeepStrictEqual(readPlot(), [{ blueprintId: "plot", bareCount: 2, matureCount: 1, minorMissingCount: 0 }]);
      missing = 0;
      await callPlan("complete");
      await patrol();
      assert.equal(readPlot().length, 1);
      await callPlan("delete");
      assert.deepEqual(readPlot(), [], "deleting the blueprint clears the report");
    }, {
      initialBlueprints: [blueprint],
      useSpatialMemory: false,
      bootSpaceId: spaceId,
      resolveSpaceId: () => spaceId,
      blueprintDesigner: {
        modelName: "architect",
        model: { id: "unused-architect", async generate() { throw new Error("Unexpected design request"); } },
        domainSpec: {
          domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Beds support crops.",
          cultivationRules: { substrateLabels: ["bed"], crops: [{ crop: "grain", property: "stage", matureValue: 3, plantWith: "kernel" }] },
        },
      },
      async observeSpatialRegion({ max }) {
        regionReads++;
        assert.ok(max.y >= 1, "patrol reads the cell above the highest substrate");
        if (!hasObservations) return [];
        return cells.flatMap(({ x, y, z, expect }, i) => {
          const breached = i >= 195 - missing;
          return [
            { x, y, z, status: "observed", actual: breached ? "empty" : expect, empty: breached },
            ...(expect !== "bed" ? [] : [{
              x, y: y + 1, z, status: "observed",
              actual: harvested && (x === 0 || x === 10) ? "empty" : "grain",
              empty: harvested && (x === 0 || x === 10),
              ...(harvested && x === 3 ? {} : { properties: { stage: harvested && x === 1 ? 3 : 1 } }),
            }]),
          ];
        });
      },
    });
  });

  it("invalidates cached blueprint patrol reports immediately and waits through stale in-flight patrols", async () => {
    const cells = [
      { x: 0, y: 0, z: 0, expect: "bed" },
      { x: 1, y: 0, z: 0, expect: "bed" },
      { x: 2, y: 0, z: 0, expect: "bed" },
      { x: 3, y: 0, z: 0, expect: "bed" },
    ];
    const blueprint = {
      blueprintId: "farm_invalidation", title: "Farm", status: "completed", revision: 1,
      updatedAt: 1, spaceId: "space-a", cells, ...buildBlueprintMetadata(cells),
    } as const;
    let planted = false;
    let reads = 0;
    let holdFirstRead: (() => void) | undefined;
    let holdReadPromise: Promise<void> | undefined;
    let firstReadStarted: (() => void) | undefined;
    await withCognition(async (layer) => {
      assert.equal(layer.needsBlueprintPatrolRefresh(), false);
      await layer.patrolCompletedBlueprints();
      assert.equal(reads, 1);
      assert.equal(layer.readBlueprintCultivationReports()[0]?.bareCount, 4);

      // Without invalidation, the 15s throttle retains cached reports.
      planted = true;
      await layer.patrolCompletedBlueprints();
      assert.equal(reads, 1);
      assert.equal(layer.readBlueprintCultivationReports()[0]?.bareCount, 4);

      // Invalidating clears the 15s throttle immediately and marks refresh pending.
      layer.invalidateBlueprintPatrol();
      assert.equal(layer.needsBlueprintPatrolRefresh(), true);
      await layer.patrolCompletedBlueprints();
      assert.equal(reads, 2);
      assert.equal(layer.needsBlueprintPatrolRefresh(), false);
      assert.deepEqual(layer.readBlueprintCultivationReports(), []);

      // Mid-flight invalidation forces a second fresh pass after the stale patrol finishes.
      planted = false;
      layer.invalidateBlueprintPatrol();
      const firstStarted = new Promise<void>((resolve) => { firstReadStarted = resolve; });
      holdReadPromise = new Promise<void>((resolve) => { holdFirstRead = resolve; });
      const stalePatrol = layer.patrolCompletedBlueprints({ force: true });
      await firstStarted;
      planted = true;
      layer.invalidateBlueprintPatrol();
      assert.equal(layer.needsBlueprintPatrolRefresh(), true);
      const freshPatrol = layer.patrolCompletedBlueprints({ force: true });
      holdFirstRead?.();
      await Promise.all([stalePatrol, freshPatrol]);
      assert.equal(reads, 4);
      assert.equal(layer.needsBlueprintPatrolRefresh(), false);
      assert.deepEqual(layer.readBlueprintCultivationReports(), []);
    }, {
      initialBlueprints: [blueprint],
      useSpatialMemory: false,
      bootSpaceId: "space-a",
      resolveSpaceId: () => "space-a",
      blueprintDesigner: {
        modelName: "architect",
        model: { id: "unused-architect", async generate() { throw new Error("Unexpected design request"); } },
        domainSpec: {
          domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Beds support crops.",
          cultivationRules: { substrateLabels: ["bed"], crops: [{ crop: "grain", property: "stage", matureValue: 3, plantWith: "kernel" }] },
        },
      },
      async observeSpatialRegion() {
        reads += 1;
        const snapshotPlanted = planted;
        if (firstReadStarted !== undefined) {
          const notify = firstReadStarted;
          const gate = holdReadPromise;
          firstReadStarted = undefined;
          holdReadPromise = undefined;
          notify();
          await gate;
        }
        return cells.flatMap(({ x, y, z, expect }) => [
          { x, y, z, status: "observed", actual: expect, empty: false },
          {
            x, y: y + 1, z, status: "observed",
            actual: snapshotPlanted ? "grain" : "empty",
            empty: !snapshotPlanted,
            ...(snapshotPlanted ? { properties: { stage: 1 } } : {}),
          },
        ]);
      },
    });
  });

  it("retains established cultivation on planned and in-progress plots until observations or status change", async (t) => {
    for (const [label, status, total, established, operation] of [
      ["planned with four of eight, then paused", "planned", 8, 4, "pause"],
      ["legacy with five of nine, then paused", undefined, 9, 5, "pause"],
      ["four of eight, then paused", "in_progress", 8, 4, "pause"],
      ["four of nine falls below half, then abandoned", "in_progress", 9, 5, "abandon"],
      ["three of six falls below four, then deleted", "in_progress", 6, 4, "delete"],
      ["four of four, then completed by reconciliation", "in_progress", 4, 4, "reconcile"],
    ] as const) await t.test(label, async () => {
      const beds = Array.from({ length: total }, (_, x) => ({ x, y: 0, z: 0, expect: x % 2 === 0 ? "bed" : "tray" }));
      const cells = [...beds, { x: 12, y: 0, z: 0, expect: "post" }, { x: 13, y: 0, z: 0, expect: "empty" }];
      const plot = { blueprintId: "plot", title: "Plot", status, spaceId: "space-a", revision: 1,
        updatedAt: 5, cells, ...buildBlueprintMetadata(cells) } as const;
      const annex = [{ x: 50, y: 0, z: 0, expect: "panel" }];
      let observedBeds: number = established;
      let cropState: "mixed" | "growing" | "mature" = "mixed";
      let intact = false;
      await withCognition(async (layer) => {
        const patrol = () => layer.patrolCompletedBlueprints({ force: true });
        const read = layer.readBlueprintCultivationReports;
        const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
        const call = async (operation: string, blueprintId: string) => {
          const result = await plan.handler({ operation, blueprintId }, TOOL_CONTEXT);
          assert.equal(result.status, "completed", result.content);
        };
        assert.deepEqual(await patrol(), []);
        const first = read();
        assert.equal(first.length, 1);
        assert.partialDeepStrictEqual(first[0], { blueprintId: "plot", substrateTotal: total, observedSubstrateCount: established,
          bareCount: 1, bareSampleCoords: [{ x: 0, y: 0, z: 0 }], matureCount: 1, plantableItems: ["kernel"],
          minorMissingCount: 0, minorMissingCells: [] });
        assert.ok(!Object.hasOwn(first[0]!, "minorObstructedCount") && !Object.hasOwn(first[0]!, "minorObstructedCells"));
        await call("pause", "annex");
        assert.deepEqual(read(), first, "an unrelated blueprint update preserves the observation");
        assert.equal(layer.readActiveBlueprints().find(({ blueprintId }) => blueprintId === "plot")?.status, status);
        if (status === "in_progress") {
          await call("next_batch", "plot");
          assert.partialDeepStrictEqual(layer.readActiveBlueprints().find(({ blueprintId }) => blueprintId === "plot"),
            { status: "in_progress", revision: 1, progress: { revision: 1 } });
          assert.deepEqual(read(), first, "a progress checkpoint at the same revision preserves the observation");
        }

        for (const [reason, count, state] of [
          ["insufficient observed substrate", established - 1, "mixed"],
          ["growing crops alone", established, "growing"],
          ["no live observations", 0, "mixed"],
        ] as const) {
          observedBeds = count;
          cropState = state;
          await patrol();
          assert.deepEqual(read(), [], reason);
          observedBeds = established;
          cropState = "mature";
          await patrol();
          assert.partialDeepStrictEqual(read(), [{ bareCount: 0, matureCount: established, plantableItems: [] }], reason);
        }
        intact = true;
        await call(operation, "plot");
        assert.deepEqual(read(), [], operation);
        if (operation === "pause" || operation === "abandon") {
          await patrol();
          assert.deepEqual(read(), [], "inactive plots stay out of patrol");
        }
        if (operation === "reconcile") assert.partialDeepStrictEqual(layer.readActiveBlueprints().find(({ blueprintId }) =>
          blueprintId === "plot"), { status: "completed", revision: 1 });
      }, {
        useSpatialMemory: false, resolveSpaceId: () => "space-a", blueprintDesigner: plotDesigner,
        initialBlueprints: [plot, { ...plot, blueprintId: "annex", title: "Annex", cells: annex, ...buildBlueprintMetadata(annex) }],
        async observeSpatialRegion() {
          if (observedBeds === 0) return [];
          const observed = (x: number, y: number, actual: string) => ({ x, y, z: 0, status: "observed", actual, empty: actual === "empty" });
          return [
            ...beds.slice(0, observedBeds).flatMap(({ x, expect }) => [
              observed(x, 0, expect),
              { ...observed(x, 1, cropState === "mixed" && x === 0 ? "empty" : "grain"),
                properties: { stage: cropState === "mature" || (cropState === "mixed" && x === 1) ? 3 : 1 } },
            ]),
            observed(12, 0, intact ? "post" : "empty"), observed(13, 0, intact ? "empty" : "panel"),
          ];
        },
      });
    });
  });

  it("discards an in-progress patrol read when the plot retires or the patrol is cancelled", async () => {
    const plots = ["first", "second", "third"].map((blueprintId, index) => {
      const cells = Array.from({ length: 4 }, (_, z) => ({ x: index * 10, y: 0, z, expect: "bed" }));
      return { blueprintId, title: blueprintId, status: "in_progress" as const, revision: 1, updatedAt: 1,
        cells, ...buildBlueprintMetadata(cells) };
    });
    const events = new EventEmitter();
    const reads: string[] = [];
    const controller = new AbortController();
    await withCognition(async (layer) => {
      const entered = once(events, "entered", { signal: AbortSignal.timeout(2_000) });
      const patrol = layer.patrolCompletedBlueprints({ force: true });
      await entered;
      const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
      try {
        for (const blueprintId of ["first", "second"]) {
          const result = await plan.handler({ operation: "delete", blueprintId }, TOOL_CONTEXT);
          assert.equal(result.status, "completed", result.content);
        }
      } finally {
        events.emit("release");
        await patrol;
      }
      assert.deepEqual(reads, ["first", "third"], "retiring a later candidate skips its read");
      const before = layer.readBlueprintCultivationReports();
      assert.deepEqual(before.map(({ blueprintId }) => blueprintId), ["third"], "a pending read cannot revive a retired plot");
      await layer.patrolCompletedBlueprints({ force: true, signal: controller.signal });
      assert.deepEqual(reads, ["first", "third", "third"]);
      assert.deepEqual(layer.readBlueprintCultivationReports(), before, "cancellation preserves the last completed observation");
    }, {
      initialBlueprints: plots, useSpatialMemory: false, blueprintDesigner: plotDesigner,
      async observeSpatialRegion({ min, max }, signal) {
        const plot = plots.find(({ bounds }) => bounds.min.x >= min.x && bounds.min.x <= max.x)!;
        reads.push(plot.blueprintId);
        if (plot.blueprintId === "first") {
          const release = once(events, "release", { signal: AbortSignal.timeout(2_000) });
          events.emit("entered");
          await release;
        }
        if (signal === controller.signal) {
          controller.abort();
          return [];
        }
        return plot.cells.flatMap(({ x, y, z }) => [
          { x, y, z, status: "observed", actual: "bed", empty: false },
          { x, y: 1, z, status: "observed", actual: "empty", empty: true },
        ]);
      },
    });
  });

  it("rehydrates integrity alerts from fresh observations after reopening and restarting", async (t) => {
    const cells = [{ x: 0, y: 0, z: 0, expect: "post" }, { x: 0, y: 1, z: 0, expect: "empty" },
      { x: 1, y: 0, z: 0, expect: "empty" }, { x: 2, y: 0, z: 0, expect: "empty" }, { x: 3, y: 0, z: 0, expect: "panel" }];
    const progress = { blueprintId: "frame", revision: 1, status: "completed", updatedAt: 10, totalCells: 5, matchedCells: 4,
      missingCells: 0, misplacedCells: 0, unobservedCells: 1, completionBaseline: { completedAt: 10,
        intactSolidKeys: ["0,0,0"], matchedSolidCount: 1, toleratedWrongMaterialCount: 0, toleratedOccupiedEmptyCount: 0 } } as const;
    const frame = { blueprintId: "frame", title: "Frame", revision: 1, status: "completed", spaceId: "space-a",
      updatedAt: 10, cells, ...buildBlueprintMetadata(cells), progress } as const;
    const manual = { ...frame, blueprintId: "manual", status: "in_progress",
      progress: { ...progress, blueprintId: "manual", status: "in_progress", updatedAt: 20 },
    } as const;
    const missingPost = { baselineSolidCount: 1, breachedSolidCount: 1, integrityRatio: 0, missingByMaterial: { post: 1 },
      sampleCoords: [{ x: 0, y: 0, z: 0 }] };
    for (const [label, tolerated, reason, damaged, expected] of [
      ["missing support", false, "Observed structural damage:", ["empty", "empty", "empty", "empty"], missingPost],
      ["a previously tolerated clearance stays excluded", true, "Observed structural damage:", ["empty", "empty", "panel", "empty"], missingPost],
      ["blocked headroom", false, "Observed clearance obstruction:", ["post", "panel", "empty", "empty"], {
        baselineSolidCount: 1, breachedSolidCount: 0, integrityRatio: 1, missingByMaterial: {},
        obstructedEmptyCount: 1, obstructedByMaterial: { panel: 1 }, sampleCoords: [{ x: 0, y: 1, z: 0 }],
      }],
      ["blocked ground-level clearance", false, "Observed clearance obstruction:", ["post", "empty", "panel", "panel"], {
        baselineSolidCount: 1, breachedSolidCount: 0, integrityRatio: 1, missingByMaterial: {},
        obstructedEmptyCount: 2, obstructedByMaterial: { panel: 2 }, sampleCoords: [{ x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }],
      }],
    ] as const) await t.test(label, async () => {
      let now = 30;
      let live: readonly string[] = damaged;
      let reads = 0;
      await withCognition(async (layer, stores, openLayer) => {
        const alert = { blueprintId: "frame", title: "Frame", spaceId: "space-a", bounds: frame.bounds, detectedAt: 30, ...expected };
        assert.deepEqual(await layer.patrolCompletedBlueprints({ force: true }), [alert]);
        assert.equal(reads, 1, "the reopening tick reads the completed frame exactly once");
        const directory = join(stores.dataDir, "profiles", "profile-1", "cognitive", "shared", "blueprints");
        const disk = createDirectorySpatialBlueprintStore(directory);
        const reopened = await disk.get("frame");
        assert.ok(reopened?.status === "in_progress" && reopened.statusReason?.startsWith(reason));
        if (reason === "Observed clearance obstruction:") {
          // Earlier records may carry the reopening reason only on their progress checkpoint.
          const { statusReason: _reason, ...legacy } = reopened;
          await disk.save({ ...legacy, updatedAt: 50 });
        }
        const before = await disk.list();
        now = 100;
        const restarted = await openLayer();
        const patrol = () => restarted.patrolCompletedBlueprints({ force: true });
        assert.deepEqual(restarted.readBlueprintIntegrityAlerts(), []);
        assert.deepEqual(await patrol(), [alert], "only the structurally reopened blueprint restores its alert");
        assert.equal(reads, 2, "an ordinary in-progress blueprint with an old completion baseline needs no read");
        live = [];
        assert.deepEqual(await patrol(), [alert], "missing observations do not establish repair");
        live = cells.map(({ x, expect }) => tolerated && x === 1 ? "panel" : expect);
        assert.deepEqual(await patrol(), [], "directly observed repair clears the alert");
        assert.deepEqual(restarted.readActiveBlueprints(), before);
        assert.deepEqual(await createDirectorySpatialBlueprintStore(directory).list(), before, "read-only patrols preserve disk state");
      }, {
        initialBlueprints: [tolerated ? { ...frame, progress: { ...progress, matchedCells: 3, misplacedCells: 1,
          observedCellStatuses: { "1,0,0": "misplaced" },
          completionBaseline: { ...progress.completionBaseline, toleratedOccupiedEmptyCount: 1 } } } : frame, manual],
        useSpatialMemory: false, clock: () => now, resolveSpaceId: () => "space-a",
        async observeSpatialRegion() {
          reads++;
          return live.map((actual, index) => ({ ...cells[index]!, status: "observed", actual, empty: actual === "empty" }));
        },
      });
    });
  });

  it("ranks nearby active cultivation before building maintenance and breaks ties by distance", async () => {
    const sites = [["annex", 0, "maintenance"], ["east", 10, "mature"], ["nursery", 2, "growing"], ["west", -4, "bare"]] as const;
    const initialBlueprints = sites.map(([blueprintId, x, state]) => {
      const cells = Array.from({ length: 5 }, (_, z) => ({ x, y: 0, z, expect: state === "maintenance" || z === 4 ? "post" : "bed" }));
      return { blueprintId, title: blueprintId, status: "completed" as const, revision: 1, updatedAt: 1,
        cells, ...buildBlueprintMetadata(cells) };
    });
    const observations = sites.flatMap(([, x, state]) => Array.from({ length: 5 }, (_, z) => {
      const bare = state === "bare";
      const missing = z === 4 && (state === "maintenance" || state === "growing");
      const actual = missing ? "empty" : z === 4 || state === "maintenance" ? "post" : "bed";
      return [{ x, y: 0, z, status: "observed", actual, empty: missing },
        { x, y: 1, z, status: "observed", actual: bare ? "empty" : "grain", empty: bare, properties: { stage: state === "mature" ? 3 : 1 } }];
    }).flat());
    await withCognition(async (layer) => {
      await layer.patrolCompletedBlueprints({ force: true });
      for (const [label, x, ids] of [
        ["insertion order", undefined, ["annex", "east", "nursery", "west"]],
        ["nearest bare plot first", 0, ["west", "east", "annex", "nursery"]],
        ["nearest mature plot first", 9, ["east", "west", "nursery", "annex"]],
        ["equidistant plots retain insertion order", 3, ["east", "west", "nursery", "annex"]],
        ["horizontal boundary", 34, ["east"]],
        ["beyond horizontal boundary", 34.1, []],
        ["insertion order after projected reads", undefined, ["annex", "east", "nursery", "west"]],
      ] as const) {
        const reports = layer.readBlueprintCultivationReports(x === undefined ? undefined : { actorPosition: { x, y: 0, z: 0 } });
        assert.deepEqual(reports.map(({ blueprintId }) => blueprintId), ids, label);
      }
    }, { initialBlueprints, blueprintDesigner: plotDesigner, useSpatialMemory: false, observeSpatialRegion: async () => observations });
  });

  it("filters and ranks integrity alerts and active blueprints by space and actor proximity", async () => {
    const sites = [
      ["near-a", "space-a", 0, 0],
      ["far-a", "space-a", 12, 0],
      ["other-b", "space-b", 0, 0],
      ["unscoped", undefined, 4, 0],
    ] as const;
    const initialBlueprints = sites.map(([blueprintId, spaceId, x, y]) => {
      const cells = [{ x, y, z: 0, expect: "panel" }];
      return {
        blueprintId, title: blueprintId, status: "completed" as const, revision: 1, updatedAt: 1,
        ...(spaceId === undefined ? {} : { spaceId }),
        cells, ...buildBlueprintMetadata(cells),
      };
    });
    let currentSpace: string | undefined = "space-a";
    await withCognition(async (layer) => {
      await layer.patrolCompletedBlueprints({ force: true });
      currentSpace = "space-b";
      await layer.patrolCompletedBlueprints({ force: true });
      assert.deepEqual(
        layer.readBlueprintIntegrityAlerts().map(({ blueprintId }) => blueprintId),
        ["far-a", "near-a", "other-b"],
        "unfiltered alerts span all spaces",
      );
      for (const [label, filter, expected] of [
        ["space-a only preserves insertion order", { spaceId: "space-a" }, ["far-a", "near-a"]],
        ["space-b only", { spaceId: "space-b" }, ["other-b"]],
        ["unknown space returns empty", { spaceId: "space-c" }, []],
        ["nearest in space-a first", { spaceId: "space-a", actorPosition: { x: 2, y: 0, z: 0 } }, ["near-a", "far-a"]],
        ["equidistant preserves insertion order", { spaceId: "space-a", actorPosition: { x: 6, y: 0, z: 0 } }, ["far-a", "near-a"]],
        ["at horizontal and vertical limits", { spaceId: "space-a", actorPosition: { x: 44, y: 16, z: 0 } }, ["far-a"]],
        ["beyond horizontal limit", { spaceId: "space-a", actorPosition: { x: 44.1, y: 0, z: 0 } }, []],
        ["beyond vertical limit", { spaceId: "space-a", actorPosition: { x: 12, y: 16.1, z: 0 } }, []],
        ["below vertical limit", { spaceId: "space-a", actorPosition: { x: 0, y: -16.1, z: 0 } }, []],
      ] as const) {
        assert.deepEqual(
          layer.readBlueprintIntegrityAlerts(filter).map(({ blueprintId }) => blueprintId),
          expected,
          `integrity: ${label}`,
        );
      }
      assert.deepEqual(
        layer.readActiveBlueprints().map(({ blueprintId }) => blueprintId),
        ["far-a", "near-a", "other-b", "unscoped"],
        "unfiltered active blueprints include all spaces",
      );
      for (const [label, filter, expected] of [
        ["space-a includes unscoped blueprints", { spaceId: "space-a" }, ["far-a", "near-a", "unscoped"]],
        ["space-b excludes space-a", { spaceId: "space-b" }, ["other-b", "unscoped"]],
        ["nearest active blueprints in space-a", { spaceId: "space-a", actorPosition: { x: 10, y: 0, z: 0 } }, ["far-a", "unscoped", "near-a"]],
        ["at horizontal and vertical limits", { spaceId: "space-a", actorPosition: { x: 44, y: -16, z: 0 } }, ["far-a"]],
        ["beyond horizontal limit", { spaceId: "space-a", actorPosition: { x: 44.1, y: 0, z: 0 } }, []],
        ["beyond vertical limit", { spaceId: "space-a", actorPosition: { x: 4, y: 16.1, z: 0 } }, []],
      ] as const) {
        assert.deepEqual(
          layer.readActiveBlueprints(filter).map(({ blueprintId }) => blueprintId),
          expected,
          `active: ${label}`,
        );
      }
    }, {
      useSpatialMemory: false,
      initialBlueprints,
      resolveSpaceId: () => currentSpace,
      observeSpatialRegion: async ({ min, max }) => sites.flatMap(([, spaceId, x, y]) => {
        if (spaceId === undefined || spaceId !== currentSpace) return [];
        if (x < min.x || x > max.x || y < min.y || y > max.y) return [];
        return [{ x, y, z: 0, status: "observed" as const, actual: "empty", empty: true }];
      }),
    });
  });

  it("backfills a legacy facility after booting in another dimension", async (t) => {
    const cells = Array.from({ length: 25 }, (_, i) => ({ x: i % 5, y: 0, z: Math.floor(i / 5), expect: "panel" }));
    const observed = (x: number, y: number, z: number, actual: string) =>
      ({ x, y, z, status: "observed", actual, empty: actual === "empty" });
    const terrain = [1, 3].flatMap((z) => [
      observed(5, 0, z, "panel"), observed(5, 1, z, "empty"), observed(5, 2, z, "frame"),
    ]);
    const facility = {
      blueprintId: "legacy-facility", title: "Hall", status: "completed", revision: 1, updatedAt: 700,
      cells, ...buildBlueprintMetadata(cells),
    } as const;

    for (const [label, breached] of [["intact facility", 0], ["damaged facility", 12]] as const) {
      await t.test(label, async () => {
        let spaceId = "space-lower";
        await withCognition(async (layer, stores) => {
          const readFacility = () => createDirectorySpatialBlueprintStore(
            join(stores.dataDir, "profiles", "profile-1", "cognitive", "shared", "blueprints")
          ).get(facility.blueprintId);
          const patrol = () => layer.patrolCompletedBlueprints({ force: true });
          assert.deepEqual(await patrol(), [], "unrelated terrain cannot trigger repairs");
          assert.deepEqual(layer.readFacilityApronReports(), []);
          assert.deepEqual(await readFacility(), facility);

          spaceId = "space-overworld";
          const alerts = await patrol();
          const after = await readFacility();
          assert.partialDeepStrictEqual(after, { spaceId: "space-overworld", revision: 1 });
          if (breached === 0) {
            assert.deepEqual(alerts, []);
            assert.partialDeepStrictEqual(after, { status: "completed", updatedAt: 700 });
            assert.partialDeepStrictEqual(layer.readFacilityApronReports({ spaceId: "space-overworld" }), [{
              blueprintId: facility.blueprintId, spaceId: "space-overworld", floatingRemnantCount: 2,
            }]);
          } else {
            assert.partialDeepStrictEqual(alerts, [{ blueprintId: facility.blueprintId, breachedSolidCount: 12 }]);
            assert.partialDeepStrictEqual(after, { status: "in_progress" });
            assert.deepEqual(layer.readFacilityApronReports(), []);
          }
        }, {
          bootSpaceId: "space-lower",
          initialBlueprints: [facility],
          useSpatialMemory: false,
          resolveSpaceId: () => spaceId,
          async observeSpatialRegion() {
            return [
              ...cells.map(({ x, y, z }, i) => observed(x, y, z, spaceId === "space-lower" || i < breached ? "empty" : "panel")),
              ...terrain,
            ];
          },
        });
      });
    }
  });

  it("uses a bounded ground read for tall facilities and skips it after damage or beyond the volume cap", async () => {
    const floor = Array.from({ length: 25 }, (_, i) => ({ x: i % 5, y: 0, z: Math.floor(i / 5), expect: "panel" }));
    const obs = (x: number, y: number, z: number, actual: string) =>
      ({ x, y, z, status: "observed", actual, empty: actual === "empty" });
    const pit = [5, 6, 7].flatMap(x => [0, 1, 2, 3].flatMap(z => {
      const y = x < 7 && z >= 1 && z <= 2 ? -3 : 0;
      return [obs(x, y, z, "panel"), obs(x, y + 1, z, "empty")];
    }));
    for (const { name, farCell, integrityBounds, apronBounds } of [
      {
        name: "tall facility", farCell: { x: 4, y: 60, z: 4 },
        integrityBounds: { min: { x: -2, y: -3, z: -2 }, max: { x: 6, y: 61, z: 6 } },
        apronBounds: { min: { x: -7, y: -5, z: -7 }, max: { x: 11, y: 4, z: 11 } },
      },
      {
        name: "wide facility", farCell: { x: 41, y: 0, z: 41 },
        integrityBounds: { min: { x: -2, y: -3, z: -2 }, max: { x: 43, y: 1, z: 43 } },
      },
    ]) {
      let damaged = false;
      const reads: unknown[] = [];
      await withCognition(async (layer) => {
        const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
        const cells = [...floor, { ...farCell, expect: "panel" }];
        const reply = await plan.handler({
          operation: "define", blueprintId: "facility", title: name,
          cells, observed: cells.map(({ x, y, z }) => obs(x, y, z, "panel")),
        }, TOOL_CONTEXT);
        assert.equal(reply.status, "completed", reply.content);
        assert.deepEqual(await layer.patrolCompletedBlueprints({ force: true }), [], name);
        assert.deepEqual(reads, apronBounds === undefined ? [integrityBounds] : [integrityBounds, apronBounds], name);
        if (apronBounds === undefined) {
          assert.deepEqual(layer.readFacilityApronReports(), [], name);
        } else {
          assert.partialDeepStrictEqual(layer.readFacilityApronReports()[0], {
            pitCount: 4,
            priorityPatch: {
              bounds: { min: { x: 5, y: -3, z: 0 }, max: { x: 7, y: 1, z: 3 } },
              pitColumns: 4, rimY: 0, fillCellsEstimate: 12,
            },
          }, name);
          assert.deepEqual(layer.readFacilityApronReports({ spaceId: "space-a" }), [], "a space filter requires a verified report");
          const analyze = layer.tools.find(({ name }) => name === "cognitive__analyze")!;
          const survey = await analyze.handler({ operation: "context", moduleIds: ["environment"] }, TOOL_CONTEXT);
          assert.equal(survey.status, "completed", survey.content);
          assert.match(survey.content, /nearest patch siteBounds=\(5,-3,0\)\.\.\(7,1,3\), rim y=0/);
          damaged = true;
          reads.length = 0;
          const alerts = await layer.patrolCompletedBlueprints({ force: true });
          assert.equal(alerts[0]?.breachedSolidCount, 4, name);
          assert.deepEqual(reads, [integrityBounds], name);
          assert.deepEqual(layer.readFacilityApronReports(), [], name);
        }
      }, {
        useSpatialMemory: false,
        async observeSpatialRegion(bounds) {
          reads.push(bounds);
          if (bounds.min.y === -5) return pit;
          return damaged ? floor.slice(0, 4).map(({ x, y, z }) => obs(x, y, z, "empty")) : [];
        },
      });
    }
  });

  it("retains typed facility conditions when a survey contains many integrity alerts", async () => {
    const material = "laminated-panel-".repeat(5);
    const cell = { x: 1, y: 0, z: 1, expect: material };
    const intact = { ...cell, status: "observed", actual: material, empty: false };
    await withCognition(async (layer) => {
      const plan = layer.tools.find((tool) => tool.name === "blueprint__plan")!;
      for (let i = 0; i < 25; i++) {
        const args = { blueprintId: `panel-${i}`, observed: [intact] };
        for (const operation of ["define", "complete"]) {
          const reply = await plan.handler({ ...args, operation, title: "Inspection ".repeat(14), cells: [cell] }, TOOL_CONTEXT);
          assert.equal(reply.status, "completed", reply.content);
        }
      }
      assert.equal((await layer.patrolCompletedBlueprints({ force: true })).length, 25);
      const analyze = layer.tools.find((tool) => tool.name === "cognitive__analyze")!;
      const reply = await analyze.handler({ operation: "evaluate", moduleIds: ["economics", "environment"],
        subject: { kind: "project", projectId: "inspect" },
      }, TOOL_CONTEXT);
      assert.equal(reply.status, "completed", reply.content);
      assert.ok(Buffer.byteLength(reply.content) <= 32_768);
      const body = JSON.parse(reply.content) as CognitiveAnalysisResult;
      assert.equal(body.operation, "evaluate");
      const domain = body.result.domainResults?.find((entry) => entry.moduleId === "environment")?.result;
      assert.equal(domain?.kind, "environment");
      assert.equal(domain.value.operational?.status, "degraded");
      assert.equal(domain.value.maintenance?.status, "repair-required");
      assert.ok(Buffer.byteLength(JSON.stringify(domain.value)) <= 3584);
      assert.ok(body.diagnostics.issues.some((issue) => issue.code === "facility_components_truncated"));
    }, { useSpatialMemory: false, async observeSpatialRegion() { return [{ ...intact, actual: "empty", empty: true }]; } });
  });

  it("patrols completed blueprints and clears factual alerts only after repair or retirement", async () => {
    for (const resolution of ["repair", "abandon", "pause", "delete"] as const) {
      const cell = { x: 1, y: 0, z: 1, expect: "panel" };
      const intact = { ...cell, status: "observed", actual: "panel", empty: false };
      const breached = { ...intact, actual: "empty", empty: true };
      let observation = { ...breached, status: "occluded" };
      let reads = 0;
      await withCognition(async (layer) => {
        const plan = layer.tools.find((tool) => tool.name === "blueprint__plan")!;
        const analyze = layer.tools.find((tool) => tool.name === "cognitive__analyze")!;
        const blueprintId = "panel";
        const callPlan = async (operation: string, args: Record<string, unknown> = {}) => {
          const reply = await plan.handler({ operation, blueprintId, ...args }, TOOL_CONTEXT);
          assert.equal(reply.status, "completed", reply.content);
        };
        const readEnvironment = () => analyze.handler({ operation: "context", moduleIds: ["environment"] }, TOOL_CONTEXT);
        await callPlan("define", { title: "Panel", cells: [cell], observed: [intact] });
        await callPlan("complete", { observed: [intact] });
        assert.equal(reads, 0);
        assert.match((await readEnvironment()).content, /state_not_supplied/);

        assert.deepEqual(await layer.patrolCompletedBlueprints({ signal: TOOL_CONTEXT.signal }), []);
        observation = breached;
        assert.deepEqual(await layer.patrolCompletedBlueprints({ signal: TOOL_CONTEXT.signal }), []);
        assert.equal(reads, 1, resolution);
        const patrol = layer.patrolCompletedBlueprints({ force: true, signal: TOOL_CONTEXT.signal });
        assert.deepEqual(await layer.patrolCompletedBlueprints({ force: true, signal: TOOL_CONTEXT.signal }), []);
        const alerts = await patrol;
        assert.deepEqual(alerts, [{
          blueprintId, title: "Panel", bounds: { min: { x: 1, y: 0, z: 1 }, max: { x: 1, y: 0, z: 1 } },
          baselineSolidCount: 1, breachedSolidCount: 1, integrityRatio: 0,
          missingByMaterial: { panel: 1 }, sampleCoords: [{ x: 1, y: 0, z: 1 }], detectedAt: 1_000,
        }]);
        assert.deepEqual(layer.readBlueprintIntegrityAlerts(), alerts);
        assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{
          blueprintId, status: "in_progress", progress: { missingCells: 1 },
        }]);
        const degraded = await readEnvironment();
        assert.equal(degraded.status, "completed", degraded.content);
        assert.match(degraded.content, /facility\.operational\.degraded/);
        assert.match(degraded.content, /facility\.maintenance\.repair-required/);
        assert.match(degraded.content, /1\/1.*panel x1/);

        if (resolution === "repair") {
          await callPlan("reconcile", { observed: [{ ...breached, status: "occluded" }] });
          assert.deepEqual(layer.readBlueprintIntegrityAlerts(), alerts);
          await callPlan("reconcile", { observed: [intact] });
        } else {
          await callPlan(resolution);
        }
        assert.deepEqual(layer.readBlueprintIntegrityAlerts(), [], resolution);
        assert.match((await readEnvironment()).content, /state_not_supplied/);
      }, {
        useSpatialMemory: resolution === "repair",
        cognitiveStates: new Map(),
        async observeSpatialRegion(_bounds, signal) {
          assert.equal(signal, TOOL_CONTEXT.signal);
          reads++;
          return [observation];
        },
      });
    }
  });

  it("tracks clearance and structural evidence independently as repairs are observed", async () => {
    const panels = [0, 1, 2].map((x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const clearance = panels.map((cell) => ({ ...cell, y: 1, expect: "empty" }));
    const cells = [...panels, ...clearance];
    const blueprintId = "passage";
    const intact = cells.map((c) => ({ ...c, actual: c.expect, status: "observed", empty: c.expect === "empty" }));
    const observed = intact.map((c) => {
      const actual = c.y === 1 && c.x < 2 ? (c.x === 0 ? "rubble" : "trim") : c.x === 2 ? "empty" : c.actual;
      return { ...c, actual, empty: actual === "empty" };
    });
    await withCognition(async (layer) => {
      const [alert] = await layer.patrolCompletedBlueprints({ force: true });
      assert.partialDeepStrictEqual(alert, {
        breachedSolidCount: 1, obstructedEmptyCount: 2, missingByMaterial: { panel: 1 },
        obstructedByMaterial: { rubble: 1, trim: 1 },
        sampleCoords: [{ x: 2, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 1, y: 1, z: 0 }],
      });
      const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
      const reconcile = async (readings: typeof intact) => {
        const result = await plan.handler({ operation: "reconcile", blueprintId, observed: readings }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        return layer.readBlueprintIntegrityAlerts();
      };
      const partial = await reconcile(observed.map((c) => c.x === 0 || c.y === 0 ? { ...c, actual: c.expect, empty: c.expect === "empty" } : c));
      assert.partialDeepStrictEqual(partial, [{
        breachedSolidCount: 0, integrityRatio: 1, missingByMaterial: {}, obstructedEmptyCount: 1,
        obstructedByMaterial: { trim: 1 }, sampleCoords: [{ x: 1, y: 1, z: 0 }],
      }]);
      const environment = layer.tools.find(({ name }) => name === "cognitive__analyze")!;
      const facts = await environment.handler({ operation: "context", moduleIds: ["environment"] }, TOOL_CONTEXT);
      assert.match(facts.content, /1 required empty cell\(s\) blocked.*trim x1/);
      assert.deepEqual(await reconcile(intact), []);
      assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{ blueprintId, status: "completed" }]);
    }, {
      initialBlueprints: [{ blueprintId, title: "Passage", revision: 1, status: "completed", updatedAt: 1,
        cells, ...buildBlueprintMetadata(cells) }],
      useSpatialMemory: false, cognitiveStates: new Map(), observeSpatialRegion: async () => observed,
    });
  });

  it("patrols substantially-built uncompleted blueprints for solid breaches while skipping unbuilt or retired plans", async () => {
    const solids = [0, 1, 2, 3, 4, 5, 6, 7].map((x) => ({ x, y: 0, z: 0, expect: x === 7 ? "oak_door" : "panel" }));
    const clearances = [0, 1, 2, 3].map((x) => ({ x, y: 1, z: 0, expect: "empty" }));
    const cells = [...solids, ...clearances];
    const intactBuiltStatuses: Record<string, "matched" | "misplaced"> = {
      "0,0,0": "matched",
      "1,0,0": "matched",
      "2,0,0": "matched",
      "3,0,0": "matched",
      "4,0,0": "matched",
      "5,0,0": "matched",
      "6,0,0": "matched",
      "7,0,0": "misplaced",
      "0,1,0": "misplaced",
      "1,1,0": "misplaced",
      "2,1,0": "misplaced",
      "3,1,0": "misplaced",
    };
    const makeRecord = (
      blueprintId: string,
      status: "planned" | "in_progress" | "paused" | "abandoned",
      observedCellStatuses?: Record<string, "matched" | "missing" | "misplaced">,
    ): SpatialBlueprintRecord => ({
      blueprintId,
      title: `Shelter ${blueprintId}`,
      revision: 1,
      status,
      updatedAt: 1,
      cells,
      ...buildBlueprintMetadata(cells),
      ...(observedCellStatuses === undefined ? {} : {
        progress: {
          blueprintId,
          revision: 1,
          status,
          totalCells: cells.length,
          matchedCells: Object.values(observedCellStatuses).filter((s) => s === "matched").length,
          missingCells: Object.values(observedCellStatuses).filter((s) => s === "missing").length,
          misplacedCells: Object.values(observedCellStatuses).filter((s) => s === "misplaced").length,
          unobservedCells: 0,
          observedCellStatuses,
          updatedAt: 1,
        },
      }),
    });

    const cases = [
      {
        label: "substantially-built planned blueprint detects solid breach without clearance noise and clears on repair",
        record: makeRecord("built-planned", "planned", intactBuiltStatuses),
        expectPatrolled: true,
      },
      {
        label: "substantially-built in_progress blueprint detects solid breach without clearance noise and clears on repair",
        record: makeRecord("built-progress", "in_progress", intactBuiltStatuses),
        expectPatrolled: true,
      },
      {
        label: "brand-new unbuilt planned blueprint without progress is not patrolled",
        record: makeRecord("fresh-planned", "planned", undefined),
        expectPatrolled: false,
      },
      {
        label: "partially built planned blueprint below 50% built threshold is not patrolled",
        record: makeRecord("partial-planned", "planned", {
          "0,0,0": "matched",
          "1,0,0": "matched",
          "2,0,0": "missing",
          "3,0,0": "missing",
          "4,0,0": "missing",
          "5,0,0": "missing",
        }),
        expectPatrolled: false,
      },
      {
        label: "paused substantially-built blueprint is not patrolled",
        record: makeRecord("paused-built", "paused", intactBuiltStatuses),
        expectPatrolled: false,
      },
      {
        label: "abandoned substantially-built blueprint is not patrolled",
        record: makeRecord("abandoned-built", "abandoned", intactBuiltStatuses),
        expectPatrolled: false,
      },
    ] as const;

    for (const row of cases) {
      let reads = 0;
      const breachedObs = [
        ...[0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0, status: "observed" as const, actual: "panel", empty: false })),
        ...[4, 5, 6, 7].map((x) => ({ x, y: 0, z: 0, status: "observed" as const, actual: "empty", empty: true })),
        // Occupied un-excavated headroom cells must NEVER trigger clearance alerts on an uncompleted blueprint.
        ...[0, 1, 2, 3].map((x) => ({ x, y: 1, z: 0, status: "observed" as const, actual: "rubble", empty: false })),
      ];
      let liveObs = breachedObs;
      await withCognition(async (layer) => {
        const alerts1 = await layer.patrolCompletedBlueprints({ force: true });
        if (!row.expectPatrolled) {
          assert.equal(reads, 0, row.label);
          assert.deepEqual(alerts1, [], row.label);
          return;
        }
        assert.equal(reads, 1, row.label);
        assert.equal(alerts1.length, 1, row.label);
        assert.partialDeepStrictEqual(alerts1[0], {
          blueprintId: row.record.blueprintId,
          baselineSolidCount: 8,
          breachedSolidCount: 4,
          missingByMaterial: { panel: 3, oak_door: 1 },
        });
        assert.equal(alerts1[0]?.obstructedEmptyCount, undefined, `${row.label}: uncompleted patrol must ignore clearance`);
        assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{
          blueprintId: row.record.blueprintId,
          status: "in_progress",
          progress: {
            missingCells: 4,
            completionBaseline: { uncompletedBaseline: true },
          },
        }]);

        // Second patrol while still damaged keeps ignoring un-excavated clearance cells.
        const alerts2 = await layer.patrolCompletedBlueprints({ force: true });
        assert.equal(alerts2.length, 1, `${row.label}: second patrol retains solid breach`);
        assert.equal(alerts2[0]?.obstructedEmptyCount, undefined, `${row.label}: second patrol still ignores clearance`);

        // Repairing the 4 breached solids clears the integrity alert even while empty headroom cells stay occupied.
        liveObs = breachedObs.map((cell) =>
          cell.y === 0 && cell.x >= 4 && cell.x <= 6
            ? { ...cell, actual: "panel", empty: false }
            : cell.y === 0 && cell.x === 7
              ? { ...cell, actual: "birch_door", empty: false }
              : cell
        );
        const alerts3 = await layer.patrolCompletedBlueprints({ force: true });
        assert.deepEqual(alerts3, [], `${row.label}: repairing breached solids clears alert`);
      }, {
        initialBlueprints: [row.record],
        useSpatialMemory: false,
        cognitiveStates: new Map(),
        observeSpatialRegion: async () => {
          reads++;
          return liveObs;
        },
      });
    }
  });

  it("forwards the blueprint design domain's non-supporting labels to the planning tool", async () => {
    const events = new EventEmitter();
    await withCognition(async (layer) => {
      const plan = layer.tools.find((tool) => tool.name === "blueprint__plan");
      const design = layer.tools.find((tool) => tool.name === "blueprint__design");
      assert.ok(plan);
      assert.ok(design);
      const blueprintId = "domain-panel";
      const properties = plan.parameters.properties as Record<string, { enum?: string[] }>;
      assert.ok(properties.operation?.enum?.includes("next_batch"));
      assert.ok(!properties.operation?.enum?.includes("define"));
      assert.ok(plan.validateArguments);
      for (const field of ["title", "note", "shape", "cells", "route"]) {
        assert.ok(!(field in properties), field);
        assert.ok(plan.validateArguments({ operation: "list", [field]: "" }, plan).length, field);
      }
      assert.doesNotMatch(plan.description, /define/);
      assert.ok(plan.validateArguments({ operation: "define", blueprintId }, plan).length);
      const disabled = await plan.handler({
        operation: "define", blueprintId, title: "Panel", cells: [{ x: 0, y: 1, z: 0, expect: "panel" }],
      }, TOOL_CONTEXT);
      assert.partialDeepStrictEqual(disabled, {
        status: "failed", metadata: { errorCode: "manual_define_disabled" },
      });

      const completed = once(events, "completed", { signal: AbortSignal.timeout(5_000) });
      const defined = await design.handler({
        blueprintId, intent: "Design a panel",
        siteBounds: { min: { x: 0, y: 1, z: 0 }, max: { x: 0, y: 1, z: 0 } },
      }, TOOL_CONTEXT);
      assert.equal(defined.status, "completed", defined.content);
      const [job] = await completed;
      assert.equal(job.status, "completed", job.errorMessage);
      for (const [actual, expected] of [["cover", 0], ["footing", 1]] as const) {
        const result = await plan.handler({
          operation: "next_batch", blueprintId, observed: [
            { x: 0, y: 1, z: 0, actual: "empty" },
            { x: 0, y: 0, z: 0, actual },
          ],
        }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        assert.equal(JSON.parse(result.content).batch.length, expected, actual);
      }
      await layer.disposeBlueprintDesigner();
    }, {
      blueprintDesigner: {
        modelName: "architect",
        onJobCompleted: (job, blueprint) => events.emit("completed", job, blueprint),
        domainSpec: {
          domainId: "test.geometry",
          representation: "voxel-3d",
          designPrompt: "Cover does not support neighboring cells.",
          nonSupportingLabels: ["cover"],
        },
        model: {
          id: "test-architect",
          async generate(request) {
            return {
              finishReason: "stop",
              content: JSON.stringify({
                title: "Panel",
                cells: [[0, 1, 0, "panel", "assembly"]],
                route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
              }),
              metadata: { providerId: "test-architect", model: request.model },
            };
          },
        },
      },
    });
  });

  it("uses domain-tolerated clearance labels in design, planning, and integrity patrol", async () => {
    const blueprintId = "furnished-room";
    const floor = { x: 0, y: 0, z: 0, expect: "floor" };
    const clearance = { x: 1, y: 0, z: 0, expect: "empty" };
    const intactFloor = { ...floor, actual: "floor", status: "observed", empty: false };
    const fixture = { ...clearance, actual: "fixture", status: "observed", empty: false };
    const events = new EventEmitter();
    let live = [intactFloor, fixture];
    await withCognition(async (layer) => {
      const plan = layer.tools.find((tool) => tool.name === "blueprint__plan");
      const design = layer.tools.find((tool) => tool.name === "blueprint__design");
      assert.ok(plan);
      assert.ok(design);
      const completedDesign = once(events, "completed", { signal: AbortSignal.timeout(5_000) });
      const request = await design.handler({
        blueprintId, intent: "Design a furnished room",
        siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      }, TOOL_CONTEXT);
      assert.equal(request.status, "completed", request.content);
      const [job, blueprint] = await completedDesign;
      assert.equal(job.status, "completed", job.errorMessage);
      assert.partialDeepStrictEqual(blueprint.progress, { matchedCells: 2, misplacedCells: 0 });

      const callPlan = async (operation: string, args: Record<string, unknown>) => {
        const result = await plan.handler({ operation, blueprintId, ...args }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        return JSON.parse(result.content);
      };
      for (const [actual, batch] of [
        ["fixture", []],
        ["pillar", [{ ...clearance, actual: "pillar", action: "clear" }]],
      ] as const) {
        const result = await callPlan("next_batch", { observed: [intactFloor, { ...fixture, actual }] });
        assert.deepEqual(result.batch, batch, actual);
      }
      const completion = await callPlan("complete", { observed: [intactFloor, fixture] });
      assert.equal(completion.completionBaseline.toleratedOccupiedEmptyCount, 0);
      live = [{ ...intactFloor, actual: "empty", empty: true }, fixture];
      assert.partialDeepStrictEqual(await layer.patrolCompletedBlueprints({ force: true }), [{
        blueprintId, breachedSolidCount: 1, missingByMaterial: { floor: 1 },
      }]);
      assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{
        blueprintId, progress: { missingCells: 1, misplacedCells: 0, observedCellStatuses: { "1,0,0": "matched" } },
      }]);
      await layer.disposeBlueprintDesigner();
    }, {
      useSpatialMemory: false,
      async observeSpatialRegion() { return live; },
      blueprintDesigner: {
        modelName: "architect",
        onJobCompleted: (job, blueprint) => events.emit("completed", job, blueprint),
        domainSpec: {
          domainId: "test.geometry",
          representation: "voxel-3d",
          designPrompt: "Fixtures can occupy clearances.",
          toleratedEmptyLabels: ["fixture"],
        },
        model: {
          id: "test-architect",
          async generate(request) {
            return {
              finishReason: "stop",
              content: JSON.stringify({
                title: "Furnished room",
                cells: [[0, 0, 0, "floor", "assembly"], [1, 0, 0, "empty", "assembly"]],
                route: { phases: [{ phaseId: "assembly", title: "Assemble room" }] },
              }),
              metadata: { providerId: "test-architect", model: request.model },
            };
          },
        },
      },
    });
  });

  it("uses the design domain's equivalent materials and transformations for planning and integrity patrol", async () => {
    const events = new EventEmitter();
    const blueprintId = "domain-surface";
    const target = { x: 0, y: 0, z: 0, expect: "tilled_soil" };
    const ground = { x: 1, y: 0, z: 0, expect: "turf" };
    const observeSurface = (actual: string) => ({ ...target, actual, empty: actual === "empty", status: "observed" });
    const intact = observeSurface("tilled_soil");
    const changedGround = { ...ground, actual: "soil", empty: false, status: "observed" };
    let live = [observeSurface("empty"), changedGround];
    await withCognition(async (layer) => {
      const plan = layer.tools.find((tool) => tool.name === "blueprint__plan");
      const design = layer.tools.find((tool) => tool.name === "blueprint__design");
      assert.ok(plan);
      assert.ok(design);
      const completed = once(events, "completed", { signal: AbortSignal.timeout(5_000) });
      const defined = await design.handler({
        blueprintId, intent: "Design a surface",
        siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
      }, TOOL_CONTEXT);
      assert.equal(defined.status, "completed", defined.content);
      const [job] = await completed;
      assert.equal(job.status, "completed", job.errorMessage);
      const callPlan = async (operation: string, observed: readonly unknown[]) => {
        const result = await plan.handler({ operation, blueprintId, observed }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        return JSON.parse(result.content);
      };
      const base = await callPlan("next_batch", [...live, { x: 0, y: -1, z: 0, actual: "footing" }]);
      assert.partialDeepStrictEqual(base.batch, [{
        ...target, expect: "soil", targetExpect: "tilled_soil", action: "place_or_set",
      }]);
      for (const [actual, placement] of [
        ["soil", { expect: "tilled_soil", action: "transform_in_place" }],
        ["turf", { expect: "tilled_soil", action: "transform_in_place" }],
        ["coarse_soil", { expect: "soil", targetExpect: "tilled_soil", action: "clear" }],
      ] as const) {
        const result = await callPlan("next_batch", [observeSurface(actual), changedGround]);
        assert.deepEqual(result.batch, [{ ...target, actual, ...placement }], actual);
      }
      await callPlan("complete", [intact, { ...changedGround, actual: "turf" }]);
      live = [intact, changedGround];
      assert.deepEqual(await layer.patrolCompletedBlueprints({ force: true }), []);
      const expectedAlert = [{ blueprintId, breachedSolidCount: 1, missingByMaterial: { tilled_soil: 1 } }];
      for (const actual of ["soil", "turf"]) {
        live = [observeSurface(actual), changedGround];
        assert.partialDeepStrictEqual(await layer.patrolCompletedBlueprints({ force: true }), expectedAlert, actual);
        assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{ blueprintId, progress: {
          observedCellStatuses: { "0,0,0": "misplaced", "1,0,0": "matched" },
        } }], actual);
        const repair = await callPlan("next_batch", live);
        assert.deepEqual(repair.batch, [{ ...target, actual, action: "transform_in_place" }], actual);
        assert.partialDeepStrictEqual(layer.readBlueprintIntegrityAlerts(), expectedAlert, actual);
        live = [intact, changedGround];
        await callPlan("complete", live);
        assert.deepEqual(layer.readBlueprintIntegrityAlerts(), [], actual);
      }
      await layer.disposeBlueprintDesigner();
    }, {
      useSpatialMemory: false,
      async observeSpatialRegion() { return live; },
      blueprintDesigner: {
        modelName: "architect",
        onJobCompleted: (job, blueprint) => events.emit("completed", job, blueprint),
        domainSpec: {
          domainId: "test.geometry",
          representation: "voxel-3d",
          designPrompt: "Surface types can change in place.",
          inPlaceTransformations: [{ from: ["soil", "turf"], to: "tilled_soil", placeWhenEmpty: "soil" }],
          equivalentMaterialGroups: [{ members: ["soil", "turf"], placeWith: "soil" }],
        },
        model: {
          id: "test-architect",
          async generate(request) {
            return {
              finishReason: "stop",
              content: JSON.stringify({
                title: "Surface",
                cells: [[0, 0, 0, "tilled_soil", "surface"], [1, 0, 0, "turf", "surface"]],
                route: { phases: [{ phaseId: "surface", title: "Finish surface" }] },
              }),
              metadata: { providerId: "test-architect", model: request.model },
            };
          },
        },
      },
    });
  });

  it("accepts subgrade substitutes and reports canonical repair materials for completed blueprints", async () => {
    const blueprintId = "legacy-footing";
    const cells = [
      { x: 0, y: 0, z: 0, expect: "tilled", role: "subgrade" },
      { x: 1, y: 0, z: 0, expect: "crust", role: "subgrade" },
    ] as const;
    const intact = cells.map(({ x, y, z }) => ({ x, y, z, actual: "grit", status: "observed", empty: false }));
    let live = intact;
    let spaceId: string | undefined;
    await withCognition(async (layer) => {
      const patrol = () => layer.patrolCompletedBlueprints({ force: true });
      assert.deepEqual(await patrol(), [], "subgrade substitutes do not degrade the blueprint");
      spaceId = "room-a";
      assert.deepEqual(await patrol(), []);
      assert.partialDeepStrictEqual(layer.readActiveBlueprints(), [{ blueprintId, status: "completed", spaceId }]);

      const plan = layer.tools.find(({ name }) => name === "blueprint__plan")!;
      const reconciled = await plan.handler({ operation: "reconcile", blueprintId, observed: intact }, TOOL_CONTEXT);
      assert.equal(reconciled.status, "completed", reconciled.content);
      assert.partialDeepStrictEqual(JSON.parse(reconciled.content), {
        materialProgress: { tilled: { matched: 1 }, fill: { matched: 1 } },
      });

      live = intact.map((cell) => ({ ...cell, actual: "empty", empty: true }));
      const alerts = await patrol();
      assert.partialDeepStrictEqual(alerts, [{ blueprintId, breachedSolidCount: 2 }]);
      assert.deepEqual(alerts[0]?.missingByMaterial, { tilled: 1, fill: 1 });
      live = [intact[0]!, live[1]!];
      const partial = await plan.handler({ operation: "reconcile", blueprintId, observed: live }, TOOL_CONTEXT);
      assert.equal(partial.status, "completed", partial.content);
      const remaining = layer.readBlueprintIntegrityAlerts();
      assert.partialDeepStrictEqual(remaining, [{ blueprintId, breachedSolidCount: 1 }]);
      assert.deepEqual(remaining[0]?.missingByMaterial, { fill: 1 });
    }, {
      useSpatialMemory: false,
      resolveSpaceId: () => spaceId,
      async observeSpatialRegion() { return live; },
      initialBlueprints: [{
        blueprintId, title: "Legacy footing", status: "completed", revision: 1, updatedAt: 1,
        cells, ...buildBlueprintMetadata(cells),
      }],
      blueprintDesigner: {
        modelName: "architect",
        model: { id: "unused-architect", async generate() { throw new Error("Unexpected design request"); } },
        domainSpec: {
          domainId: "test.geometry",
          representation: "voxel-3d",
          designPrompt: "Grit and fill can be used as subgrade.",
          equivalentMaterialGroups: [{ members: ["crust", "fill"], placeWith: "fill" }],
          inPlaceTransformations: [{ from: ["grit"], to: "tilled" }],
          subgradeMaterialGroup: { members: ["fill", "grit"], placeWith: "fill" },
        },
      },
    });
  });

  it("forwards optional blueprint designer reasoning to the architect model", async () => {
    const high = { enabled: true, effort: "high" } as const;
    const low = { enabled: true, effort: "low" } as const;
    for (const [label, reasoning, initialReasoning, expected] of [
      ["explicit effort", high, undefined, high],
      ["provider default", undefined, undefined, undefined],
      ["fresh draft override", high, low, low],
    ] as const) {
      const requests: ModelRequest[] = [];
      const events = new EventEmitter();
      await withCognition(async (layer) => {
        const design = layer.tools.find((tool) => tool.name === "blueprint__design");
        assert.ok(design, label);
        const completed = once(events, "completed", { signal: AbortSignal.timeout(5_000) });
        const result = await design.handler({
          blueprintId: "panel",
          intent: "Design a panel",
          siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
        }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", `${label}: ${result.content}`);
        const [job, blueprint] = await completed;
        assert.equal(job.status, "completed", job.errorMessage);
        assert.equal(blueprint.blueprintId, "panel");
        await layer.disposeBlueprintDesigner();
        const closed = await design.handler({ operation: "list_jobs" }, TOOL_CONTEXT);
        assert.equal(closed.metadata?.errorCode, "unavailable");
      }, {
        blueprintDesigner: {
          modelName: "architect",
          reasoning,
          initialReasoning,
          onJobCompleted: (job, blueprint) => events.emit("completed", job, blueprint),
          model: {
            id: "test-architect",
            async generate(request) {
              requests.push(request);
              return {
                finishReason: "stop",
                content: JSON.stringify({
                  title: "Panel",
                  cells: [[0, 0, 0, "panel", "assembly"]],
                  route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
                }),
                metadata: { providerId: "test-architect", model: request.model },
              };
            },
          },
        },
      });
      assert.equal(requests.length, 1, label);
      if (expected === undefined) {
        assert.equal(Object.hasOwn(requests[0], "reasoning"), false, label);
      } else {
        assert.deepEqual(requests[0].reasoning, expected, label);
      }
    }
  });

  it("drains a stalled blueprint worker on disposal or its configured deadline", async () => {
    for (const operation of ["dispose", "timeout"] as const) {
      const events = new EventEmitter();
      await withCognition(async (layer) => {
        const design = layer.tools.find(tool => tool.name === "blueprint__design")!;
        const started = once(events, "generating", { signal: AbortSignal.timeout(5_000) });
        const terminal = operation === "timeout" ? once(events, "terminal", { signal: AbortSignal.timeout(5_000) }) : undefined;
        const result = await design.handler({
          blueprintId: "stalled", intent: "Design a panel",
          siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
        }, TOOL_CONTEXT);
        assert.equal(JSON.parse(result.content).status, "running");
        const [signal] = await started;
        if (terminal) await terminal;
        await layer.disposeBlueprintDesigner();
        assert.equal(signal.aborted, true, operation);
        const [job] = layer.readBlueprintDesignJobs();
        assert.equal(job?.errorCode, operation === "dispose" ? "runtime_disconnected" : "design_timeout");
        assert.deepEqual(layer.readActiveBlueprints(), []);
      }, {
        blueprintDesigner: {
          modelName: "architect",
          maxDurationMs: operation === "timeout" ? 100 : undefined,
          onJobCompleted: () => events.emit("terminal"),
          model: {
            id: "stalled",
            generate(_request, signal) { events.emit("generating", signal); return new Promise(() => {}); },
          },
        },
      });
    }
  });

  it("persists spatial blueprints fail-closed and preserves cache on write failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-store-"));
    try {
      const storePath = join(dir, "spatial-blueprints.json");
      const storeA = createFileSpatialBlueprintStore(storePath);
      assert.deepEqual(await storeA.list(), []);

      const record = {
        blueprintId: "frame-1",
        revision: 1,
        title: "Frame",
        bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
        cells: [
          { x: 0, y: 0, z: 0, expect: "mat_a" },
          { x: 1, y: 0, z: 0, expect: "empty" },
        ],
        solidCount: 1,
        emptyCount: 1,
        countsByExpect: { mat_a: 1, empty: 1 },
        updatedAt: 100,
      };
      await storeA.save(record);

      // Fresh instance reloads persisted record from disk.
      const storeB = createFileSpatialBlueprintStore(storePath);
      const reloaded = await storeB.get("frame-1");
      assert.deepEqual(reloaded, record);
      assert.equal(await storeB.delete("frame-1"), true);
      assert.equal(await storeB.delete("frame-1"), false);
      assert.equal(await storeB.get("frame-1"), null);

      // Corrupt root shape fails closed instead of silently returning [].
      const corruptPath = join(dir, "corrupt.json");
      await writeFile(corruptPath, JSON.stringify({ wrong: true }), "utf8");
      const corruptStore = createFileSpatialBlueprintStore(corruptPath);
      await assert.rejects(() => corruptStore.list(), /corrupt spatial blueprint store/);

      // Malformed record fails closed.
      const badRecPath = join(dir, "bad-record.json");
      await writeFile(
        badRecPath,
        JSON.stringify({ version: 1, records: [{ blueprintId: "x" }] }),
        "utf8"
      );
      const badRecStore = createFileSpatialBlueprintStore(badRecPath);
      await assert.rejects(() => badRecStore.list(), /records\[0\]/);

      // Concurrent saves serialize cleanly without lost updates.
      const recordB = { ...record, blueprintId: "frame-2", title: "Frame 2" };
      const concurrentPath = join(dir, "concurrent.json");
      const concurrentStore = createFileSpatialBlueprintStore(concurrentPath);
      await Promise.all([
        concurrentStore.save(record),
        concurrentStore.save(recordB),
      ]);
      const reloadedConcurrent = createFileSpatialBlueprintStore(concurrentPath);
      assert.deepEqual(
        (await reloadedConcurrent.list()).map((entry) => entry.blueprintId),
        ["frame-1", "frame-2"]
      );

      // Failed disk write leaves in-memory cache unchanged (no cache/disk divergence).
      const writablePath = join(dir, "sub", "bp.json");
      const storeC = createFileSpatialBlueprintStore(writablePath);
      assert.deepEqual(await storeC.list(), []);
      await mkdir(writablePath, { recursive: true });
      await assert.rejects(() => storeC.save(record));
      assert.equal(await storeC.get("frame-1"), null);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("allows four seconds for a default spatial query", () => {
    assert.equal(SPATIAL_DEFAULT_LIMITS.remainingWallTimeMs, 4_000);
  });

  it("rebinds spatial resource queries and blueprint observations across epochs and spaces", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-bp-epoch-"));
    const stores = await createDeploymentStores({ dataDir, clock: () => 1_000 });
    const module = createGridworldAdapterModule();
    const baseHost = await module.createHost({
      connection: { seed: 0, tokenCount: 1 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    const frameRef = {
      providerId: "test:voxel",
      resourceType: "spatial-frame" as const,
      resourceId: "frame-1",
      revision: "f1",
    };
    let currentEpoch = "epoch-1";
    let dimension = "overworld";
    const seenEpochs: string[] = [];
    const seenSpaces: string[] = [];
    const windows: { min: readonly number[]; max: readonly number[] }[] = [];
    const makeIdentity = (epoch: string, spaceId: string) => ({
      scope: {
        worldId: WORLD.worldId,
        worldKey: WORLD.worldKey,
        generation: WORLD.generation,
        adapterId: "gridworld",
        packageId: "pkg:gridworld",
        gameId: "gridworld",
        environmentBindingId: "envbind:test",
        sourceId: "gridworld:source",
        spaceId,
        representation: "voxel-3d" as const,
        frameRef,
        sourceProviderId: "test:voxel",
        sourceEpoch: epoch,
      },
      binding: {
        worldId: WORLD.worldId,
        generation: WORLD.generation,
        adapterId: "gridworld",
        packageId: "pkg:gridworld",
        gameId: "gridworld",
        worldKey: WORLD.worldKey,
        environmentBindingId: "envbind:test",
        sourceId: "gridworld:source",
        sourceProviderId: "test:voxel",
        sourceEpoch: epoch,
      },
    });
    const host: CognitionOptions["host"] = Object.create(baseHost);
    host.readSpatialIdentity = (spaceId) => makeIdentity(currentEpoch, spaceId);
    Object.defineProperty(host, "spatialFacts", {
      value: {
        async describe() {
          return {
            providerId: "test:voxel",
            spaces: [
              {
                spaceId: dimension,
                representation: "voxel-3d" as const,
                frame: {
                  kind: "metric-3d" as const,
                  axes: [
                    { name: "x", unit: "block", direction: "+x" },
                    { name: "y", unit: "block", direction: "+y" },
                    { name: "z", unit: "block", direction: "+z" },
                  ],
                  unit: "block",
                  resolution: 1,
                  up: "+y",
                  revision: "f1",
                },
                capabilities: [{
                  operationId: "spatial.read.voxel-window/v1", contractVersion: "1",
                  representations: ["voxel-3d"], fields: ["occupancy", "material"],
                  supportsSnapshotConsistency: true, supportsVersionValidation: true,
                }],
                limitations: [],
                changeSubscription: false,
              },
            ],
            diagnostics: {
              completeness: "complete" as const,
              failedProviderIds: [],
              notQueriedProviderIds: [],
              truncated: false,
              issues: [],
            },
          };
        },
        async readWindow(query) {
          seenEpochs.push(query.scope.sourceEpoch);
          seenSpaces.push(query.scope.spaceId);
          if (query.target.kind === "metric-window" && query.target.bounds.kind === "bounds-3d") {
            windows.push(query.target.bounds);
          }
          return {
            snapshot: {
              scope: query.scope,
              revision: `rev-${query.scope.sourceEpoch}`,
              sourceEpoch: query.scope.sourceEpoch,
              elements: [
                {
                  partitionId: "p0",
                  coordinates: [0, 0, 0],
                  state: "occupied" as const,
                  material: "stone",
                  version: "v1",
                },
              ],
              partitions: [],
              interfaces: [],
              coverage: {
                requestedExtent: "bounds-3d:0,0,0:0,0,0",
                readExtent: "bounds-3d:0,0,0:0,0,0",
                elementCount: 1,
                observedEmpty: 0,
                observedOccupied: 1,
                observedPresent: 0,
                unknown: 0,
                notResident: 0,
                unreadable: 0,
                unscanned: 0,
                partitionsRead: 1,
                gaps: [],
                complete: true,
              },
              truncated: false,
            },
            diagnostics: {
              completeness: "complete" as const,
              failedProviderIds: [],
              notQueriedProviderIds: [],
              truncated: false,
              issues: [],
            },
          };
        },
        async validateRefs(query) {
          return {
            referenceEpoch: currentEpoch,
            results: query.dependencies.map((dependency) => ({ dependency, status: "unchanged" })),
            diagnostics: {
              completeness: "complete" as const,
              failedProviderIds: [],
              notQueriedProviderIds: [],
              truncated: false,
              issues: [],
            },
          };
        },
        async subscribeChanges() {
          return { async close() {} };
        },
      } satisfies SpatialFactsPort,
    });
    try {
      const initial = makeIdentity("epoch-1", "overworld");
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "profile-bp",
        partition: "shared",
        stores,
        host,
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-bp" },
        world: WORLD,
        environment: environment(),
        spatial: {
          sourceProviderId: "test:voxel",
          space: { spaceId: "overworld", representation: "voxel-3d", frameRef },
          target: {
            kind: "metric-window",
            bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [2, 2, 2] },
          },
          resolveSpaceId: async () => dimension,
          resolveTarget: (spaceId) => ({
            kind: "metric-window",
            bounds: { kind: "bounds-3d", frameRef, min: [spaceId === "lower_realm" ? -2 : 0, 0, 0], max: [2, 2, 2] },
          }),
          scope: initial.scope,
          binding: initial.binding,
        },
        clock: () => 1_000,
      });
      const service = createResourceService({
        access: { sessionId: "session-1", principalKey: "agent-1" },
        view: () => ({
          generation: 0, providers: layer.providers,
          info: { generation: 0, sessionId: "session-1", providerIds: ["test:voxel"], toolNames: [], catalogRevision: "1" },
        }),
      });
      const resourceTools = createResourceTools({ service });
      const query = resourceTools.find((tool) => tool.name === "resource__query")!;
      const read = resourceTools.find((tool) => tool.name === "resource__read")!;
      const checkQuery = async (expectedSpace: string, expectedEpoch: string, expectedMin: number) => {
        const start = seenEpochs.length;
        const result = await query.handler({ source: "spatial", query: "stone" }, TOOL_CONTEXT);
        assert.equal(result.status, "completed", result.content);
        assert.ok(result.content.includes(`Spatial overview: ${expectedSpace}`), result.content);
        assert.ok(result.content.includes(`window=[${expectedMin},0,0]`), result.content);
        assert.deepEqual([...new Set(seenEpochs.slice(start))], [expectedEpoch]);
        assert.deepEqual([...new Set(seenSpaces.slice(start))], [expectedSpace]);
        const { ref } = JSON.parse(result.content).entries[0];
        const detail = await read.handler({ ref, mode: "exact" }, TOOL_CONTEXT);
        assert.equal(detail.status, "completed", detail.content);
        return ref as string;
      };
      const planTool = layer.tools.find((tool) => tool.name === "blueprint__plan");
      assert.ok(planTool !== undefined);
      const saved = await planTool.handler(
        {
          operation: "define",
          blueprintId: "bp-epoch",
          title: "Epoch test",
          origin: { x: 0, y: 0, z: 0 },
          cells: [{ x: 0, y: 0, z: 0, expect: "stone" }],
        },
        TOOL_CONTEXT
      );
      assert.equal(saved.status, "completed", saved.content);

      const firstReconcile = await planTool.handler(
        { operation: "reconcile", blueprintId: "bp-epoch" },
        TOOL_CONTEXT
      );
      assert.equal(firstReconcile.status, "completed", firstReconcile.content);
      assert.deepEqual(windows.at(-1)?.min, [-2, -3, -2]);
      assert.deepEqual(windows.at(-1)?.max, [2, 1, 2]);
      assert.deepEqual(seenEpochs, ["epoch-1", "epoch-1"]);
      await checkQuery("overworld", "epoch-1", 0);

      // Rotate sourceEpoch (simulating adapter reconnect) and verify reconcile still succeeds.
      currentEpoch = "epoch-2";
      const secondReconcile = await planTool.handler(
        { operation: "reconcile", blueprintId: "bp-epoch" },
        TOOL_CONTEXT
      );
      assert.equal(secondReconcile.status, "completed", secondReconcile.content);
      assert.equal(seenEpochs.at(-1), "epoch-2");
      const previousRef = await checkQuery("overworld", "epoch-2", 0);

      dimension = "lower_realm";
      const previous = await read.handler({ ref: previousRef, mode: "exact" }, TOOL_CONTEXT);
      assert.equal(previous.metadata?.errorCode, "resource_not_found", previous.content);
      await checkQuery("lower_realm", "epoch-2", -2);
      const thirdReconcile = await planTool.handler({ operation: "reconcile", blueprintId: "bp-epoch" }, TOOL_CONTEXT);
      assert.equal(thirdReconcile.status, "completed", thirdReconcile.content);
      assert.equal(seenSpaces.at(-1), "lower_realm");
      await layer.disposeBlueprintDesigner();
    } finally {
      await baseHost.shutdown();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("rebinds to a replaced live spatialFacts port after reconnect even when sourceEpoch resets", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-port-rotate-"));
    const stores = await createDeploymentStores({ dataDir, clock: () => 1_000 });
    const module = createGridworldAdapterModule();
    const baseHost = await module.createHost({
      connection: { seed: 0, tokenCount: 1 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: { entries: [] },
    });
    const frameRef = {
      providerId: "test:voxel",
      resourceType: "spatial-frame" as const,
      resourceId: "frame-1",
      revision: "f1",
    };
    let currentBindingId = "envbind:session-1";
    let currentEpoch = "1";
    let closedOldPortCalls = 0;
    const seenPortTags: string[] = [];

    const makeIdentity = (bindingId: string, epoch: string, spaceId: string) => ({
      scope: {
        worldId: WORLD.worldId,
        worldKey: WORLD.worldKey,
        generation: WORLD.generation,
        adapterId: "gridworld",
        packageId: "pkg:gridworld",
        gameId: "gridworld",
        environmentBindingId: bindingId,
        sourceId: "gridworld:source",
        spaceId,
        representation: "voxel-3d" as const,
        frameRef,
        sourceProviderId: "test:voxel",
        sourceEpoch: epoch,
      },
      binding: {
        worldId: WORLD.worldId,
        generation: WORLD.generation,
        adapterId: "gridworld",
        packageId: "pkg:gridworld",
        gameId: "gridworld",
        worldKey: WORLD.worldKey,
        environmentBindingId: bindingId,
        sourceId: "gridworld:source",
        sourceProviderId: "test:voxel",
        sourceEpoch: epoch,
      },
    });

    const makePort = (tag: string): { port: SpatialFactsPort; close: () => void } => {
      let closed = false;
      const assertOpen = () => {
        if (closed) {
          closedOldPortCalls += 1;
          throw new Error(`closed port ${tag} must not be queried after reconnect`);
        }
      };
      const port: SpatialFactsPort = {
        async describe() {
          assertOpen();
          seenPortTags.push(`${tag}:describe`);
          return {
            providerId: "test:voxel",
            spaces: [
              {
                spaceId: "overworld",
                representation: "voxel-3d" as const,
                frame: {
                  kind: "metric-3d" as const,
                  axes: [
                    { name: "x", unit: "block", direction: "+x" },
                    { name: "y", unit: "block", direction: "+y" },
                    { name: "z", unit: "block", direction: "+z" },
                  ],
                  unit: "block",
                  resolution: 1,
                  up: "+y",
                  revision: "f1",
                },
                capabilities: [{
                  operationId: "spatial.read.voxel-window/v1", contractVersion: "1",
                  representations: ["voxel-3d"], fields: ["occupancy", "material"],
                  supportsSnapshotConsistency: true, supportsVersionValidation: true,
                }],
                limitations: [],
                changeSubscription: false,
              },
            ],
            diagnostics: {
              completeness: "complete" as const,
              failedProviderIds: [],
              notQueriedProviderIds: [],
              truncated: false,
              issues: [],
            },
          };
        },
        async readWindow(query) {
          assertOpen();
          seenPortTags.push(`${tag}:readWindow`);
          return {
            snapshot: {
              scope: query.scope,
              revision: `rev-${tag}`,
              sourceEpoch: query.scope.sourceEpoch,
              elements: [
                {
                  partitionId: "p0",
                  coordinates: [0, 0, 0],
                  state: "occupied" as const,
                  material: "stone",
                  version: "v1",
                },
              ],
              partitions: [],
              interfaces: [],
              coverage: {
                requestedExtent: "bounds-3d:0,0,0:0,0,0",
                readExtent: "bounds-3d:0,0,0:0,0,0",
                elementCount: 1,
                observedEmpty: 0,
                observedOccupied: 1,
                observedPresent: 0,
                unknown: 0,
                notResident: 0,
                unreadable: 0,
                unscanned: 0,
                partitionsRead: 1,
                gaps: [],
                complete: true,
              },
              truncated: false,
            },
            diagnostics: {
              completeness: "complete" as const,
              failedProviderIds: [],
              notQueriedProviderIds: [],
              truncated: false,
              issues: [],
            },
          };
        },
        async validateRefs(query) {
          assertOpen();
          return {
            referenceEpoch: query.scope.sourceEpoch,
            results: query.dependencies.map((dependency) => ({ dependency, status: "unchanged" })),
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
      return { port, close: () => { closed = true; } };
    };

    const firstPort = makePort("port-1");
    const secondPort = makePort("port-2");
    let activePort: SpatialFactsPort | undefined = firstPort.port;

    const host: CognitionOptions["host"] = Object.create(baseHost);
    host.readSpatialIdentity = (spaceId) =>
      activePort === undefined ? undefined : makeIdentity(currentBindingId, currentEpoch, spaceId);
    Object.defineProperty(host, "spatialFacts", {
      get: () => activePort,
      configurable: true,
    });

    try {
      const initial = makeIdentity(currentBindingId, currentEpoch, "overworld");
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "profile-port-rotate",
        partition: "shared",
        stores,
        host,
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-port-rotate" },
        world: WORLD,
        environment: environment(),
        spatial: {
          sourceProviderId: "test:voxel",
          space: { spaceId: "overworld", representation: "voxel-3d", frameRef },
          target: {
            kind: "metric-window",
            bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [2, 2, 2] },
          },
          resolveSpaceId: async () => "overworld",
          scope: initial.scope,
          binding: initial.binding,
        },
        clock: () => 1_000,
      });
      const service = createResourceService({
        access: { sessionId: "session-1", principalKey: "agent-1" },
        view: () => ({
          generation: 0, providers: layer.providers,
          info: { generation: 0, sessionId: "session-1", providerIds: ["test:voxel"], toolNames: [], catalogRevision: "1" },
        }),
      });
      const resourceTools = createResourceTools({ service });
      const query = resourceTools.find((tool) => tool.name === "resource__query")!;
      const planTool = layer.tools.find((tool) => tool.name === "blueprint__plan")!;

      const saved = await planTool.handler(
        {
          operation: "define",
          blueprintId: "bp-rotate",
          title: "Port rotate test",
          origin: { x: 0, y: 0, z: 0 },
          cells: [{ x: 0, y: 0, z: 0, expect: "stone" }],
        },
        TOOL_CONTEXT
      );
      assert.equal(saved.status, "completed", saved.content);

      const firstQuery = await query.handler({ source: "spatial", query: "stone" }, TOOL_CONTEXT);
      assert.equal(firstQuery.status, "completed", firstQuery.content);
      assert.ok(seenPortTags.some((tag) => tag.startsWith("port-1:")));

      // Simulate transient unavailability mid-reconnect when host.spatialFacts is undefined.
      firstPort.close();
      activePort = undefined;
      const unavailableReconcile = await planTool.handler(
        { operation: "reconcile", blueprintId: "bp-rotate" },
        TOOL_CONTEXT
      );
      assert.equal(unavailableReconcile.status, "failed");
      assert.equal(unavailableReconcile.metadata?.errorCode, "provider_unavailable");
      assert.equal(closedOldPortCalls, 0);

      // Reconnect completes with a fresh port instance and new binding id, while sourceEpoch resets to "1".
      currentBindingId = "envbind:session-2";
      currentEpoch = "1";
      activePort = secondPort.port;

      const afterQuery = await query.handler({ source: "spatial", query: "stone" }, TOOL_CONTEXT);
      assert.equal(afterQuery.status, "completed", afterQuery.content);
      const afterReconcile = await planTool.handler(
        { operation: "reconcile", blueprintId: "bp-rotate" },
        TOOL_CONTEXT
      );
      assert.equal(afterReconcile.status, "completed", afterReconcile.content);
      assert.equal(closedOldPortCalls, 0);
      assert.ok(seenPortTags.includes("port-2:readWindow"));
      await layer.disposeBlueprintDesigner();
    } finally {
      await baseHost.shutdown();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("persists worsened reopened damage during patrol and shields live alerts from unrelated blueprint updates", async () => {
    const farmCells = Array.from({ length: 6 }, (_, x) => ({ x, y: 1, z: 0, expect: "soil" }));
    const initialFarm = {
      blueprintId: "farm",
      title: "Farm",
      revision: 1,
      status: "in_progress" as const,
      statusReason: "Observed structural damage: 2/6 intact solid cells breached (66.7% intact; missing soil x2)",
      spaceId: "space-a",
      updatedAt: 10,
      cells: farmCells,
      ...buildBlueprintMetadata(farmCells),
      progress: {
        blueprintId: "farm",
        revision: 1,
        status: "in_progress" as const,
        statusReason: "Observed structural damage: 2/6 intact solid cells breached (66.7% intact; missing soil x2)",
        updatedAt: 10,
        totalCells: 6,
        matchedCells: 4,
        missingCells: 2,
        misplacedCells: 0,
        unobservedCells: 0,
        observedCellStatuses: {
          "0,1,0": "matched" as const, "1,1,0": "matched" as const, "2,1,0": "matched" as const,
          "3,1,0": "matched" as const, "4,1,0": "missing" as const, "5,1,0": "missing" as const,
        },
        completionBaseline: {
          completedAt: 5,
          intactSolidKeys: farmCells.map(({ x, y, z }) => `${x},${y},${z}`),
          matchedSolidCount: 6,
          toleratedWrongMaterialCount: 0,
          toleratedOccupiedEmptyCount: 0,
        },
      },
    };
    const otherCells = [{ x: 20, y: 1, z: 0, expect: "stone" }];
    const otherBlueprint = {
      blueprintId: "other",
      title: "Other",
      revision: 1,
      status: "planned" as const,
      spaceId: "space-a",
      updatedAt: 10,
      cells: otherCells,
      ...buildBlueprintMetadata(otherCells),
    };
    let now = 100;
    let missingCount = 4;
    await withCognition(async (layer, stores) => {
      const plan = layer.tools.find((tool) => tool.name === "blueprint__plan");
      assert.ok(plan);
      const alerts = await layer.patrolCompletedBlueprints({ force: true });
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]?.breachedSolidCount, 4, "patrol detects worsened 4/6 damage");

      // Reopened patrol persists worsened damage to disk and activeBlueprints.
      const disk = createDirectorySpatialBlueprintStore(
        join(stores.dataDir, "profiles", "profile-1", "cognitive", "shared", "blueprints")
      );
      const saved = await disk.get("farm");
      assert.equal(saved?.progress?.missingCells, 4);
      assert.equal(saved?.progress?.matchedCells, 2);
      assert.match(saved?.statusReason ?? "", /^Observed structural damage: 4\/6 intact solid cells breached/);

      // A partial/sub-threshold or non-persisted live alert must NOT be reverted when another blueprint updates.
      now = 200;
      missingCount = 1;
      const minorAlerts = await layer.patrolCompletedBlueprints({ force: true });
      assert.equal(minorAlerts.length, 1);
      assert.equal(minorAlerts[0]?.breachedSolidCount, 1);

      now = 210;
      const otherReconcile = await plan.handler({
        operation: "reconcile",
        blueprintId: "other",
        observed: [{ x: 20, y: 1, z: 0, actual: "empty" }],
      }, TOOL_CONTEXT);
      assert.equal(otherReconcile.status, "completed");
      assert.equal(
        layer.readBlueprintIntegrityAlerts()[0]?.breachedSolidCount,
        1,
        "unrelated blueprint update must not revert farm's live alert against stale disk progress"
      );

      // Same-blueprint reconcile/next_batch repair DOES clear the alert immediately.
      now = 220;
      const farmRepair = await plan.handler({
        operation: "reconcile",
        blueprintId: "farm",
        observed: farmCells.map(({ x, y, z }) => ({ x, y, z, actual: "soil" })),
      }, TOOL_CONTEXT);
      assert.equal(farmRepair.status, "completed");
      assert.deepEqual(layer.readBlueprintIntegrityAlerts(), []);
    }, {
      initialBlueprints: [initialFarm, otherBlueprint],
      useSpatialMemory: false,
      clock: () => now,
      resolveSpaceId: () => "space-a",
      async observeSpatialRegion(bounds) {
        if (bounds.min.x >= 15) return [{ x: 20, y: 1, z: 0, status: "observed", actual: "empty", empty: true }];
        return farmCells.map(({ x, y, z }) => ({
          x, y, z, status: "observed",
          actual: x >= 6 - missingCount ? "empty" : "soil",
          empty: x >= 6 - missingCount,
        }));
      },
    });
  });

  it("disables blueprint tools, stores, and patrols when blueprintsEnabled is false", async () => {
    let regionReads = 0;
    await withCognition(async (layer, stores) => {
      assert.equal(
        layer.tools.some((tool) => tool.name.startsWith("blueprint__")),
        false,
        "no blueprint tools may be registered when blueprintsEnabled is false"
      );
      assert.deepEqual(layer.readActiveBlueprints(), []);
      assert.deepEqual(layer.readBlueprintIntegrityAlerts(), []);
      assert.deepEqual(layer.readFacilityApronReports(), []);
      assert.deepEqual(layer.readBlueprintCultivationReports(), []);
      assert.deepEqual(layer.readBlueprintDesignJobs(), []);
      layer.invalidateBlueprintPatrol();
      assert.equal(layer.needsBlueprintPatrolRefresh(), false);
      assert.deepEqual(await layer.patrolCompletedBlueprints({ force: true }), []);
      assert.equal(regionReads, 0, "patrol must not read spatial regions when blueprints are disabled");
      await layer.disposeBlueprintDesigner();
      const cognitiveDir = join(stores.dataDir, "profiles", "profile-1", "cognitive", "shared");
      const files: string[] = await readdir(cognitiveDir).catch(() => []);
      assert.equal(files.includes("blueprints"), false);
      assert.equal(files.includes("blueprint-design-jobs.json"), false);
    }, {
      blueprintsEnabled: false,
      blueprintDesigner: {
        model: {
          id: "unused",
          async generate() {
            throw new Error("designer model must not be called when disabled");
          },
        },
        modelName: "unused",
      },
      async observeSpatialRegion() {
        regionReads += 1;
        return [];
      },
    });
  });
});

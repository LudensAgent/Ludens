import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createCognitionLayer,
  createFileSpatialBlueprintStore,
} from "@ludens/composition/cognition";
import { createDeploymentStores } from "@ludens/composition/stores";
import { deriveEnvironmentBindingId } from "@ludens/composition/events";
import {
  createGridworldAdapterModule,
  GRIDWORLD_EVENT_SOURCE_ID,
  GRIDWORLD_SPATIAL_FRAME,
  GRIDWORLD_SPATIAL_SPACE,
} from "@ludens/gridworld-adapter";
import {
  DEFAULT_RESOURCE_QUERY_LIMITS,
  type L3SpatialEnvironmentIdentity,
} from "@ludens/core/extensions";
import type { ToolCallContext } from "@ludens/core/tools/types.ts";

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
    layer: Awaited<ReturnType<typeof createCognitionLayer>>,
    stores: Awaited<ReturnType<typeof createDeploymentStores>>
  ) => Promise<void>
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-cognition-"));
  const stores = await createDeploymentStores({ dataDir });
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
      profileId: "profile-1",
      partition: "shared",
      stores,
      host,
      scope: { type: "agent", agentId: "agent-1" },
      memoryScope: { kind: "shared", profileId: "profile-1" },
      world: WORLD,
      environment: environment(),
      knowledgeDomains: ["gridworld.mechanics", "other.domain"],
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
      },
      cognitiveStates: new Map<string, unknown>([
        ["economics", { snapshots: [] }],
        ["environment", { facilityId: "facility-1" }],
      ]),
      clock: () => 1_000,
    });
    await run(layer, stores);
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

describe("createCognitionLayer", () => {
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
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "profile-econ",
        partition: "shared",
        stores,
        host,
        scope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-econ" },
        world: WORLD,
        environment: environment(),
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
      assert.match(combinedRes.content, /crystal/);
      assert.match(combinedRes.content, /observed-facilities/);
      assert.match(combinedRes.content, /game%3Ablock%3A12%2C64%2C-8/);
    } finally {
      await host.shutdown();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

  it("re-binds spatialBlueprintReader bridge and scope when host sourceEpoch rotates", async () => {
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
    const seenEpochs: string[] = [];
    const makeIdentity = (epoch: string) => ({
      scope: {
        worldId: WORLD.worldId,
        worldKey: WORLD.worldKey,
        generation: WORLD.generation,
        adapterId: "gridworld",
        packageId: "pkg:gridworld",
        gameId: "gridworld",
        environmentBindingId: "envbind:test",
        sourceId: "gridworld:source",
        spaceId: "overworld",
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
    const host = {
      ...baseHost,
      readSpatialIdentity: () => makeIdentity(currentEpoch),
      spatialFacts: {
        providerId: "test:voxel",
        async describe() {
          return {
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
        async readWindow(query: { readonly scope: { readonly sourceEpoch: string } }) {
          seenEpochs.push(query.scope.sourceEpoch);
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
        async validateRefs() {
          return {
            statuses: [],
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
      },
    };
    try {
      const initial = makeIdentity("epoch-1");
      const layer = await createCognitionLayer({
        dataDir,
        profileId: "profile-bp",
        partition: "shared",
        stores,
        host: host as never,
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
          scope: initial.scope,
          binding: initial.binding,
        },
        clock: () => 1_000,
      });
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

      // Rotate sourceEpoch (simulating adapter reconnect) and verify reconcile still succeeds.
      currentEpoch = "epoch-2";
      const secondReconcile = await planTool.handler(
        { operation: "reconcile", blueprintId: "bp-epoch" },
        TOOL_CONTEXT
      );
      assert.equal(secondReconcile.status, "completed", secondReconcile.content);
      assert.deepEqual(seenEpochs, ["epoch-1", "epoch-2"]);
    } finally {
      await baseHost.shutdown();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

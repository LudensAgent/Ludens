import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { GameAdapterHost } from "@ludensagent/composition/adapter-module";
import { createCognitionLayer } from "@ludensagent/composition/cognition";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import { createGoalProgressTracker } from "@ludensagent/composition/goal-progress";
import { createAdapterCatalog, createPackageLifecycle, createPackageStateStore } from "@ludensagent/composition/packages";
import { createProfileStore, createSessionSpecStore } from "@ludensagent/composition/profiles";
import { createSessionService } from "@ludensagent/composition/session-service";
import { createSessionStateStore } from "@ludensagent/composition/session-state";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import type { SpatialElementFact, SpatialFactsPort } from "@ludensagent/cognitive-resources/spatial";
import { createFileWorkingContextPersistence, createWorkingContextStore } from "@ludensagent/core/context-state";
import { createResourceService, createResourceTools } from "@ludensagent/core/extensions";
import { createFakeVoxelProvider } from "../../cognitive-resources/test/spatial-fake-voxel.ts";
import { REFERENCE } from "./packages-fixtures.ts";

test("spatial queries render the current session trail across space and namespace changes", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-spatial-visited-"));
  let now = 1_000;
  let spaceId = "overworld";
  const clock = () => now;
  const stores = await createDeploymentStores({ dataDir, clock });
  const frameRef = { providerId: "test:voxel", resourceType: "spatial-frame", resourceId: "frame", revision: "f1" };
  const bounds = { minX: -3, minY: -1, minZ: -3, maxX: 3, maxY: 3, maxZ: 3 };
  const target = { kind: "metric-window", bounds: {
    kind: "bounds-3d", frameRef,
    min: [bounds.minX, bounds.minY, bounds.minZ],
    max: [bounds.maxX, bounds.maxY, bounds.maxZ],
  } } as const;
  let sessionHost: GameAdapterHost | undefined;
  const cells: Record<string, SpatialElementFact["state"]> = {};
  for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
    for (let y = bounds.minY; y <= bounds.maxY; y += 1) {
      for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) cells[`${x},${y},${z}`] = "occupied";
    }
  }
  // A nine-cell passage with an ascending east arm and an unresolved north tip.
  for (const [x, y, z] of [
    [0, 0, -3], [0, 0, -2], [0, 0, -1], [0, 0, 0], [0, 0, 1], [0, 0, 2],
    [1, 1, 0], [2, 2, 0], [3, 2, 0],
  ] as const) {
    cells[`${x},${y},${z}`] = cells[`${x},${y + 1},${z}`] = "empty";
  }
  cells["1,-1,-3"] = "unknown";
  const catalog = await createAdapterCatalog([{
    ...REFERENCE,
    spatialFor: ({ dimension }) => ({
      space: { spaceId: dimension ?? "overworld", representation: "voxel-3d", frameRef },
      sourceProviderId: frameRef.providerId,
      target,
    }),
    async createHost(input) {
      const host = await REFERENCE.createHost(input);
      const readIdentity = host.readEnvironmentIdentity.bind(host);
      const identity = await readIdentity();
      host.readEnvironmentIdentity = async () => ({
        ...await readIdentity(),
        dimension: spaceId,
        stateSnapshot: { selfSubject: { kind: "entity", id: "avatar" }, fields: { position: "pose", dimension: "region" } },
      });
      const voxel = (spaceId: string) => createFakeVoxelProvider({
        ...input.worldIdentity, providerId: frameRef.providerId, spaceId, frameRef,
        sourceEpoch: identity.sourceEpoch, bounds, cells, clock,
      });
      Object.defineProperty(host, "spatialFacts", { value: {
        describe: (query, context) => voxel(query.scope.spaceId).describe(query, context),
        async readWindow(query, context) {
          const result = await voxel(query.scope.spaceId).readWindow(query, context);
          return { ...result, snapshot: { ...result.snapshot, scope: query.scope } };
        },
        validateRefs: (query, context) => voxel(query.scope.spaceId).validateRefs(query, context),
      } satisfies SpatialFactsPort });
      sessionHost = host;
      return host;
    },
  }]);
  const packageId = "ludens.gridworld";
  const sessionKey = "spatial-visited";
  const worldKey = "world-1";
  const world = { worldId: worldKey, generation: "gen-1", adapterId: "gridworld" };
  const profiles = createProfileStore({ dataDir });
  const stateStore = createPackageStateStore({ path: join(dataDir, "packages.json") });
  await stateStore.open();
  const lifecycle = createPackageLifecycle({ catalog, stateStore, stores, providerIdFor: () => packageId });
  const operator = { actorId: "operator", source: "test" };
  assert.equal((await lifecycle.install(packageId, operator)).ok, true);
  assert.equal((await lifecycle.enable(packageId, operator)).ok, true);
  let nextQuery: string | undefined;
  const receipts = new Map<string, string>();
  const service = createSessionService({
    dataDir, stores, profiles, specs: createSessionSpecStore({ dataDir }), states: createSessionStateStore({ dataDir }),
    catalog, lifecycle, clock, worldLedgerFileFor: () => undefined,
    worldIdentityFor: () => ({ worldKey, ...world }),
    modelFor: () => ({ id: "test", async generate(request) {
      const metadata = { providerId: "test", model: request.model };
      if (nextQuery === undefined) {
        for (const message of request.messages) {
          if (message.role === "tool" && message.toolCallId !== undefined && message.content !== undefined) {
            receipts.set(message.toolCallId, message.content);
          }
        }
        return { finishReason: "stop", content: "Done.", metadata };
      }
      const id = nextQuery;
      nextQuery = undefined;
      return { finishReason: "tool_calls", metadata, toolCalls: [
        { id, name: "resource__query", arguments: { source: "spatial", query: "overview" } },
      ] };
    } }),
  });
  t.after(async () => {
    await service.close();
    await stores.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await profiles.create({
    profileId: "agent", displayName: "Agent", persona: "Observe.",
    models: { provider: { providerId: "test" }, fast: "fast", deliberate: "deliberate" },
    memoryScope: "per_world",
  });
  await service.createSession({
    sessionKey, profileId: "agent", profileRevision: 1, packageId, worldKey,
    connection: { seed: 0, tokenCount: 1 }, limits: {}, grants: { allowedNamespaces: ["gridworld"] }, driver: {},
  });
  await service.start(sessionKey);
  const port = await service.driverPort(sessionKey);
  assert.ok(port);
  const workspace = createWorkingContextStore({ persistence: createFileWorkingContextPersistence({
    dataDir: join(dataDir, "sessions", sessionKey, "workspace"),
  }) });
  await workspace.create({ sessionId: port.sessionId, horizon: "stage", goal: "Survey the passage" });
  const provider = stores.openWorldProvider(worldKey, { trustedSourceIds: ["gridworld"], clock });

  const northTrail = "2/9 cells | armsFromCenter: N=visited, E=unvisited, S=unvisited";
  const southTrail = "2/9 cells | armsFromCenter: N=unvisited, E=unvisited, S=visited";
  const mergedTrail = "4/9 cells | armsFromCenter: N=visited, E=unvisited, S=visited";
  const footprints = {
    overworld: [[0.25, 0, -2.75], [0, 0, 2], [0, 0, 2], null, [1, 1, 0, 0]],
  } as const;
  for (const [label, scope, observed, pose, tag, passage, historical] of [
    ["empty initial trail", "overworld", undefined, undefined, "unvisited", undefined],
    ["new observation in the same space", "overworld", "overworld", "(0,0,-3)", "visited", northTrail],
    ["space switch with no recorded trail", "minecraft:the_nether", undefined, undefined, "unvisited", undefined],
    ["qualified scope and bare observation", "minecraft:the_nether", "the_nether", "(0,0,2)", "unvisited", southTrail],
    ["empty namespace suffix cannot inherit the observed trail", "other_ns:", undefined, undefined, "unvisited", undefined],
    ["exact scope wins over its alias", "minecraft:the_nether", "minecraft:the_nether", "(0,0,-3)", "visited", northTrail],
    ["bare scope and qualified observation", "the_end", "minecraft:the_end", "(0,0,-3)", "visited", northTrail],
    ["different namespace cannot inherit the bare trail", "other_ns:the_nether", undefined, undefined, "unvisited", undefined],
    ["qualified trail from a different space", "cavern", undefined, undefined, "unvisited", undefined],
    ["historical adapter cells merge with the live trail", "overworld", "overworld", "(0,0,-3)", "visited", mergedTrail, footprints],
    ["qualified scope aliases both readers", "minecraft:overworld", undefined, undefined, "visited", mergedTrail, footprints],
    ["different qualified namespace stays isolated", "other:overworld", "minecraft:overworld", "(0,0,-3)", "unvisited", undefined,
      { ...footprints, "minecraft:overworld": [[0, 0, 2]] }],
    ["bare scope aliases a matching qualified adapter history", "overworld", undefined, undefined, "visited", mergedTrail,
      { "minecraft:overworld": [[0, 0, 2]] }],
    ["non-array adapter response leaves the live trail readable", "overworld", undefined, undefined, "visited", northTrail,
      { overworld: { x: 0, y: 0, z: 2 } }],
  ] as const) {
    spaceId = scope;
    if (historical) {
      assert.ok(sessionHost);
      Object.defineProperty(sessionHost, "readVisitedSpatialCells", {
        configurable: true,
        value: (id?: string) => id === undefined ? [] : (historical as Readonly<Record<string, unknown>>)[id] ?? [],
      });
    }
    if (observed !== undefined) {
      now += 1_000;
      const reading = {
        kind: "assertion", world, subject: { kind: "entity", entityId: "avatar", worldId: world.worldId },
        origin: "observed", observedAt: now, recordedAt: now,
        source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: now }, evidenceRefs: [],
      } as const;
      const result = await provider.ingest({ world, observations: [
        { ...reading, observationId: `position-${now}`, property: { namespace: "fixture", name: "pose" },
          value: { type: "string", value: pose } },
        { ...reading, observationId: `space-${now}`, property: { namespace: "fixture", name: "region" },
          value: { type: "string", value: observed } },
      ] }, { scope: { type: "agent", agentId: sessionKey } });
      assert.deepEqual(result.results.map(entry => entry.status), ["accepted", "accepted"], label);
      await service.recordRunFinished(sessionKey);
    }
    const queryId = `query-${label}`;
    nextQuery = queryId;
    await port.runtime.run({ trigger: { type: "user_input", content: "Survey the passage." } });
    const receipt = receipts.get(queryId);
    assert.ok(receipt, label);
    assert.ok(receipt.includes(`Spatial overview: ${scope}`), `${label}: ${receipt}`);
    assert.ok(receipt.includes(`N(1 cell, y=0, near (0,0,-3)[${tag}])`), `${label}: ${receipt}`);
    if (passage === undefined) assert.doesNotMatch(receipt, /visited=|armsFromCenter/, label);
    else assert.ok(receipt.includes(`visited=${passage}`), `${label}: ${receipt}`);
  }

  await t.test("resetting the tracker clears an existing query's overworld trail", async () => {
    spaceId = "overworld";
    assert.ok(sessionHost);
    const identity = await sessionHost.readEnvironmentIdentity();
    const tracker = createGoalProgressTracker({ sessionKey });
    tracker.observeWorld({ workspace: null, at: now, currentSpace: spaceId, currentPosition: [0, 0, -3] });
    const layer = await createCognitionLayer({
      dataDir, stores, clock, profileId: "agent", partition: "shared", host: sessionHost,
      scope: { type: "agent", agentId: sessionKey },
      memoryScope: { kind: "world", profileId: "agent", worldKey },
      world: { worldKey, ...world },
      environment: {
        ...world, worldKey, packageId, gameId: identity.gameId, sourceEpoch: identity.sourceEpoch,
        sourceId: sessionHost.eventSource?.source.id ?? "gridworld:environment",
        environmentBindingId: deriveEnvironmentBindingId({ packageId, adapterId: world.adapterId, gameId: identity.gameId, world: { worldKey, ...world } }),
      },
      spatial: {
        space: { spaceId, representation: "voxel-3d", frameRef },
        sourceProviderId: frameRef.providerId, target,
        readVisitedCells: (id) => tracker.readVisitedPositions(id),
      },
    });
    const resources = createResourceService({
      access: { sessionId: port.sessionId, principalKey: sessionKey },
      view: () => ({
        generation: 0, providers: layer.providers,
        info: { generation: 0, sessionId: port.sessionId, providerIds: [frameRef.providerId], toolNames: [], catalogRevision: "1" },
      }),
    });
    const query = createResourceTools({ service: resources }).find(tool => tool.name === "resource__query");
    assert.ok(query);
    const context = {
      sessionId: port.sessionId, turnId: "reset-turn", runId: "reset-run", toolCallId: "reset-query",
      signal: new AbortController().signal,
    };
    const input = { source: "spatial", query: "overview" };
    const before = await query.handler(input, context);
    assert.equal(before.status, "completed", before.content);
    assert.match(before.content, /Spatial overview: overworld/);
    assert.match(before.content, /N\(1 cell, y=0, near \(0,0,-3\)\[visited\]\)/);
    assert.ok(before.content.includes(`visited=${northTrail}`), before.content);

    tracker.reset();
    const after = await query.handler(input, { ...context, toolCallId: "after-reset-query" });
    assert.equal(after.status, "completed", after.content);
    assert.match(after.content, /Spatial overview: overworld/);
    assert.match(after.content, /N\(1 cell, y=0, near \(0,0,-3\)\[unvisited\]\)/);
    assert.doesNotMatch(after.content, /visited=|armsFromCenter/);
  });
});

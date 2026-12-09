import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { createAdapterModuleValidator } from "@ludensagent/composition/adapter-module";
import type { BaseImplementationIdentity } from "@ludensagent/execution";
import { mapL3SpatialScope } from "@ludensagent/core/extensions";
import type { GameSignal } from "@ludensagent/core/events";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world";

import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_ADAPTER_ID,
  GRIDWORLD_BASE_BINDINGS,
  GRIDWORLD_ENVIRONMENT_REVISION,
  GRIDWORLD_EVENT_SOURCE_ID,
  GRIDWORLD_GAME_ID,
  GRIDWORLD_GAME_VERSION,
  GRIDWORLD_ITEM,
  GRIDWORLD_MODULE_ID,
  GRIDWORLD_RUNTIME_VERSION,
  GRIDWORLD_SPATIAL_FRAME,
  GRIDWORLD_SPATIAL_SPACE,
  type GridworldHost,
} from "@ludensagent/gridworld-adapter";
import {
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_CONTRACT_IDS,
  GRIDWORLD_INTEGRITY_FILES,
  GRIDWORLD_MANIFEST,
  gridworldBaseDefinition,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";

const BINDING = { portId: "gridworld-port", scopeId: "world-1" };

const IDENTITIES = new Map<string, BaseImplementationIdentity>(
  GRIDWORLD_BASE_SKILLS.map((skill, index) => [
    skill.bindingKey,
    {
      registrationId: `registration:${index + 1}`,
      providerRegistrationRevision: "revision-1",
      bindingKey: skill.bindingKey,
      implementationId: skill.implementationId,
      implementationVersion: skill.implementationVersion,
    },
  ])
);

function identityFor(bindingKey: string): BaseImplementationIdentity {
  const identity = IDENTITIES.get(bindingKey);
  if (identity === undefined) {
    throw new Error(`missing identity for ${bindingKey}`);
  }
  return identity;
}

async function createHost(
  connection: unknown = { seed: 0, tokenCount: 2 },
  entries = createGridworldImplementations(identityFor)
) {
  const module = createGridworldAdapterModule();
  const host = (await module.createHost({
    connection,
    dataDir: "unused",
    worldIdentity: { worldKey: "world-1", worldId: "world-1", generation: "gen-1" },
    baseImplementations: { entries },
  })) as GridworldHost;
  const lease = host.openLease(BINDING);
  return { module, host, lease };
}

function latestBatch(batches: readonly WorldObservationBatch[]): WorldObservationBatch {
  const batch = batches[batches.length - 1];
  assert.ok(batch !== undefined);
  return batch;
}

function agentJson(
  batch: WorldObservationBatch,
  name: string
): Record<string, unknown> | undefined {
  for (const observation of batch.observations) {
    if (observation.kind !== "assertion") {
      continue;
    }
    if (
      observation.subject.kind !== "entity" ||
      observation.subject.entityId !== "agent" ||
      observation.property.name !== name
    ) {
      continue;
    }
    return observation.value.type === "json"
      ? (observation.value.value as Record<string, unknown>)
      : undefined;
  }
  return undefined;
}

function objectIds(batch: WorldObservationBatch): readonly string[] {
  return batch.observations.flatMap((observation) =>
    observation.kind === "assertion" && observation.subject.kind === "object"
      ? [observation.subject.objectId]
      : []
  );
}

function invoke(
  host: GridworldHost,
  lease: Awaited<ReturnType<typeof createHost>>["lease"],
  bindingKey: string,
  inputs: Record<string, unknown>,
  options: { operationId?: string; signal?: AbortSignal } = {}
) {
  const identity = identityFor(bindingKey);
  return lease.skillAdapterPort
    .getBaseImplementation(identity)
    .then((implementation) => {
      assert.ok(implementation !== null);
      return implementation.invoke({
        operationId: options.operationId ?? `op-${bindingKey}`,
        implementation: identity,
        inputs,
        reservedEffects: [],
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    });
}

describe("gridworld adapter module", () => {
  it("exposes package data without goals or tasks", () => {
    assert.equal(GRIDWORLD_BASE_SKILLS.length, 3);
    assert.equal(GRIDWORLD_CONTRACTS.length, 7);
    assert.equal(
      GRIDWORLD_MANIFEST.assets.skills.base.length,
      3
    );
    assert.equal(GRIDWORLD_MANIFEST.integrity.files.length, 13);
    const description = gridworldBaseDefinition("move_step").description;
    assert.match(description, /Move the agent/);
    assert.doesNotMatch(description, /should|goal|route|first/i);
    assert.equal(
      gridworldBaseDefinition("pick").execution.contract.id,
      GRIDWORLD_CONTRACT_IDS.execPick
    );
    assert.equal(
      gridworldBaseDefinition("drop").outputContract.id,
      GRIDWORLD_CONTRACT_IDS.itemOutput
    );
  });

  it("matches the packaged manifest and integrity hashes", async () => {
    const text = await readFile(
      new URL("../assets/ludens.game.json", import.meta.url),
      "utf8"
    );
    const manifest = JSON.parse(text) as unknown as typeof GRIDWORLD_MANIFEST;
    assert.equal(manifest.packageId, GRIDWORLD_MANIFEST.packageId);
    assert.equal(
      manifest.adapter.runtime.moduleId,
      GRIDWORLD_MANIFEST.adapter.runtime.moduleId
    );
    assert.deepEqual(
      manifest.assets.skills.base.map((skill) => skill.skillId),
      GRIDWORLD_MANIFEST.assets.skills.base.map((skill) => skill.skillId)
    );
    assert.deepEqual(manifest.integrity.files, GRIDWORLD_INTEGRITY_FILES);
    for (const file of GRIDWORLD_INTEGRITY_FILES) {
      const bytes = await readFile(
        new URL(`../assets/${file.path}`, import.meta.url)
      );
      assert.equal(bytes.length, file.bytes, file.path);
      const digest = `sha256:${createHash("sha256")
        .update(bytes)
        .digest("hex")}`;
      assert.equal(digest, file.sha256, file.path);
    }
  });

  it("maps packaged base Skill ids without guessing", () => {
    for (const skill of GRIDWORLD_BASE_SKILLS) {
      assert.equal(
        gridworldBaseDefinitionFor(skill.skillId).skillId,
        skill.skillId
      );
    }
    assert.throws(
      () => gridworldBaseDefinitionFor("grid.unknown"),
      /unknown gridworld base Skill id/
    );
  });

  it("passes the composition validator", async () => {
    const { module, host, lease } = await createHost();
    const result = createAdapterModuleValidator().validate({
      module,
      manifest: {
        packageId: "ludens.gridworld",
        packageVersion: "1.0.0",
        adapter: {
          adapterId: GRIDWORLD_ADAPTER_ID,
          runtimeVersion: GRIDWORLD_RUNTIME_VERSION,
          runtime: { moduleId: GRIDWORLD_MODULE_ID },
        },
        game: { gameId: GRIDWORLD_GAME_ID },
      },
      host,
      lease,
      binding: lease.skillAdapterPort.binding,
    });
    assert.deepEqual(result, { valid: true });
  });

  it("advertises the environment and health facts", async () => {
    const { host, lease } = await createHost();
    const environment = await host.readEnvironmentIdentity();
    assert.deepEqual(environment, {
      world: { worldKey: "world-1", worldId: "world-1", generation: "gen-1" },
      adapterId: GRIDWORLD_ADAPTER_ID,
      gameId: GRIDWORLD_GAME_ID,
      gameVersion: GRIDWORLD_GAME_VERSION.value,
      environmentRevision: GRIDWORLD_ENVIRONMENT_REVISION,
      sourceEpoch: "epoch-gridworld-1",
    });
    assert.equal(host.readHealth().state, "ready");
    const snapshot = await lease.skillAdapterPort.getEnvironment();
    assert.equal(snapshot.adapterId, GRIDWORLD_ADAPTER_ID);
    assert.deepEqual(snapshot.gameVersion, GRIDWORLD_GAME_VERSION);
    const manifest = lease.gameAdapterPort.manifest;
    assert.equal(manifest.adapterId, GRIDWORLD_ADAPTER_ID);
    assert.equal(manifest.extensionVersion, GRIDWORLD_RUNTIME_VERSION);
    assert.deepEqual(lease.gameAdapterPort.getResourceProviders?.(), []);
  });

  it("returns a missing implementation for a foreign identity", async () => {
    const { lease } = await createHost();
    assert.equal(
      await lease.skillAdapterPort.getBaseImplementation({
        registrationId: "foreign",
        providerRegistrationRevision: "1",
        bindingKey: "gridworld/base/move_step",
        implementationId: "gridworld.base.move_step",
        implementationVersion: "1.0.0",
      }),
      null
    );
  });
});

describe("gridworld base skills", () => {
  it("completes a move, pick and drop", async () => {
    const { host, lease } = await createHost();
    const batches: WorldObservationBatch[] = [];
    host.subscribeObservations?.((batch) => batches.push(batch));
    const picked = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.pick, {
      item: GRIDWORLD_ITEM,
    });
    assert.equal(picked.status, "completed");
    assert.deepEqual(picked.output, { item: GRIDWORLD_ITEM, count: 1 });
    assert.deepEqual(agentJson(latestBatch(batches), "inventory"), {
      items: `${GRIDWORLD_ITEM}:1`,
    });
    const dropped = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.drop, {
      item: GRIDWORLD_ITEM,
    });
    assert.equal(dropped.status, "completed");
    assert.deepEqual(dropped.output, { item: GRIDWORLD_ITEM, count: 0 });
    const tokens = objectIds(latestBatch(batches));
    assert.ok(tokens.includes("token-2"));
    assert.ok(tokens.includes("token-1000"));
    const moved = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(moved.status, "completed");
    assert.deepEqual(moved.output, { result: "moved:east" });
    assert.deepEqual(agentJson(latestBatch(batches), "position"), {
      x: 2,
      y: 1,
    });
  });

  it("rejects invalid input, blocked cells and empty inventory", async () => {
    const { host, lease } = await createHost({ seed: 5, tokenCount: 0 });
    const invalid = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "up",
    });
    assert.equal(invalid.status, "rejected");
    assert.equal(invalid.error?.code, "invalid_target");
    const blocked = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "north",
    });
    assert.equal(blocked.status, "rejected");
    assert.equal(blocked.error?.code, "blocked");
    const emptyPick = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.pick, {
      item: GRIDWORLD_ITEM,
    });
    assert.equal(emptyPick.status, "rejected");
    const emptyDrop = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.drop, {
      item: GRIDWORLD_ITEM,
    });
    assert.equal(emptyDrop.status, "rejected");
    const wrongItem = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.pick, {
      item: "other.item",
    });
    assert.equal(wrongItem.status, "rejected");
    assert.equal(wrongItem.error?.code, "invalid_item");
  });

  it("keeps a definitive rejection when no effect was attempted", async () => {
    const { host, lease } = await createHost();
    host.injectFault("unknown");
    const rejected = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "north",
    });
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.error?.code, "blocked");
  });

  it("reports injected failure, timeout, unknown and cancellation", async () => {
    const { host, lease } = await createHost();
    host.injectFault("failed");
    const failed = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(failed.status, "failed");
    assert.equal(failed.error?.code, "injected_failure");

    host.injectFault("timeout");
    const timedOut = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(timedOut.error?.code, "operation_timeout");

    host.injectFault("unknown");
    const unknown = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(unknown.status, "unknown");

    const controller = new AbortController();
    controller.abort();
    const cancelled = await invoke(
      host,
      lease,
      GRIDWORLD_BASE_BINDINGS.move,
      { target: "east" },
      { signal: controller.signal }
    );
    assert.equal(cancelled.status, "cancelled");
  });

  it("reports a disconnect without replacing the event source", async () => {
    const { host, lease } = await createHost();
    const source = host.eventSource.source;
    host.injectFault("disconnect");
    const result = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(result.status, "unknown");
    assert.equal(host.readHealth().state, "disconnected");
    assert.equal(host.eventSource.source, source);
    const blocked = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(blocked.status, "failed");
    assert.equal(blocked.error?.code, "connection_unavailable");
    host.reconnect();
    assert.equal(host.readHealth().state, "ready");
    assert.notEqual(
      source.capabilities?.sourceEpoch,
      "epoch-gridworld-1"
    );
    assert.equal(host.eventSource.source, source);
    const resumed = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(resumed.status, "completed");
  });

  it("records monotonic progress and replays it", async () => {
    const { host, lease } = await createHost();
    const progress: number[] = [];
    const unsubscribe = lease.skillAdapterPort.subscribeOperationProgress?.(
      "op-progress",
      (event) => progress.push(event.sequence)
    );
    const result = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    }, { operationId: "op-progress" });
    assert.equal(result.status, "completed");
    assert.deepEqual(progress, [1, 2]);
    unsubscribe?.();
    unsubscribe?.();
    const page = await lease.skillAdapterPort.readOperationProgress?.({
      operationId: "op-progress",
      afterSequence: 1,
    });
    assert.equal(page?.kind, "page");
    if (page?.kind === "page") {
      assert.equal(page.page.latestSequence, 2);
      assert.equal(page.page.events.length, 1);
      assert.equal(page.page.events[0]?.sequence, 2);
      assert.equal(page.page.retentionGap, false);
      assert.equal(page.page.hasMore, false);
    }
    const missing = await lease.skillAdapterPort.readOperationProgress?.({
      operationId: "op-missing",
    });
    assert.equal(missing?.kind, "unknown_operation");
    const status = await lease.skillAdapterPort.getOperationStatus?.("op-progress");
    assert.equal(status?.status, "known");
    assert.equal(
      (await lease.skillAdapterPort.getOperationStatus?.("op-missing"))?.status,
      "unknown"
    );
    assert.deepEqual(
      await lease.skillAdapterPort.reserveEffect?.({
        operationId: "op-progress",
        implementation: identityFor(GRIDWORLD_BASE_BINDINGS.move),
        effects: [],
      }),
      { kind: "unsupported", reason: "gridworld base skills declare no effects" }
    );
  });

  it("rejects progress cursors and invalid pages", async () => {
    const { host, lease } = await createHost();
    await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    }, { operationId: "op-cursor" });
    const read = lease.skillAdapterPort.readOperationProgress;
    assert.equal(
      (await read?.({ operationId: "op-cursor", cursor: "bad" }))?.kind,
      "invalid_cursor"
    );
    assert.equal(
      (await read?.({
        operationId: "op-cursor",
        cursor: "seq:0",
        afterSequence: 0,
      }))?.kind,
      "invalid_request"
    );
    const first = await read?.({ operationId: "op-cursor", limit: 1 });
    assert.equal(first?.kind, "page");
    if (first?.kind === "page") {
      assert.equal(first.page.hasMore, true);
      assert.equal(first.page.nextCursor, "seq:1");
    }
    const second = await read?.({
      operationId: "op-cursor",
      cursor: "seq:1",
    });
    assert.equal(second?.kind, "page");
    if (second?.kind === "page") {
      assert.equal(second.page.hasMore, false);
      assert.equal(second.page.nextCursor, null);
    }
  });
});

describe("gridworld observation and event facts", () => {
  it("emits observations and a stable event source", async () => {
    const { host } = await createHost();
    const batches: WorldObservationBatch[] = [];
    const unsubscribe = host.subscribeObservations?.((batch) => batches.push(batch));
    assert.equal(batches.length, 1);
    const signals: GameSignal[] = [];
    const stop = await host.eventSource!.source.subscribe((raw) => {
      const normalized = host.eventSource!.createNormalizer("session-1").normalize(raw);
      if (Array.isArray(normalized)) {
        signals.push(...normalized);
      } else if (normalized !== null) {
        signals.push(normalized);
      }
    });
    const sessionLease = host.openLease(BINDING);
    await invoke(host, sessionLease, GRIDWORLD_BASE_BINDINGS.pick, {
      item: GRIDWORLD_ITEM,
    });
    await invoke(host, sessionLease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(batches.length, 3);
    assert.equal(signals.length, 2);
    assert.equal(signals[0]?.sessionId, "session-1");
    assert.equal(signals[0]?.source, GRIDWORLD_EVENT_SOURCE_ID);
    assert.equal(signals[0]?.type, "item_changed");
    assert.equal(signals[0]?.sequence, 1);
    assert.equal(signals[1]?.type, "entity_entered");
    assert.equal(signals[1]?.sequence, 2);
    const normalized = host.eventSource!.createNormalizer("session-1").normalize({
      type: "other",
    });
    assert.equal(normalized, null);
    stop();
    unsubscribe?.();
    assert.equal(batches.length, 3);
  });

  it("emits a declared trap setback when the agent enters a trap cell", async () => {
    const { module, host } = await createHost({
      seed: 0,
      tokenCount: 0,
      traps: [{ x: 2, y: 1 }],
    });
    const signals: GameSignal[] = [];
    const stop = await host.eventSource!.source.subscribe((raw) => {
      const normalized = host
        .eventSource!.createNormalizer("session-1")
        .normalize(raw);
      if (Array.isArray(normalized)) {
        signals.push(...normalized);
      } else if (normalized !== null) {
        signals.push(normalized);
      }
    });
    const lease = host.openLease(BINDING);
    await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    stop();
    const trap = signals.find((signal) => signal.type === "trap_triggered");
    assert.ok(trap !== undefined);
    assert.deepEqual(trap.payload, {
      cell: { x: 2, y: 1 },
      cause: "trap_cell",
      damage: 1,
    });
    assert.deepEqual(module.learningSignals, [
      {
        eventType: "trap_triggered",
        category: "setback",
        severity: "severe",
        factFields: ["cause", "damage"],
      },
    ]);
    await assert.rejects(
      () => createHost({ traps: [{ x: 99, y: 1 }] }),
      /traps\[0\]/
    );
  });

  it("serves bounded spatial facts", async () => {
    const { host } = await createHost();
    const scope = mapL3SpatialScope(
      {
        packageId: "ludens.gridworld",
        adapterId: GRIDWORLD_ADAPTER_ID,
        gameId: GRIDWORLD_GAME_ID,
        worldKey: "world-1",
        worldId: "world-1",
        generation: "gen-1",
        environmentBindingId: "binding-1",
        sourceId: GRIDWORLD_EVENT_SOURCE_ID,
        sourceEpoch: "epoch-gridworld-1",
      },
      { sourceProviderId: "gridworld.spatial", allowDefaultGeneration: true },
      GRIDWORLD_SPATIAL_SPACE
    );
    const described = await host.spatialFacts!.describe(
      { scope },
      { scope: { type: "global" }, spatialScope: scope }
    );
    assert.equal(described.spaces[0]?.representation, "voxel-3d");
    const read = await host.spatialFacts!.readWindow(
      {
        scope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: GRIDWORLD_SPATIAL_FRAME,
            min: [0, 0, 0],
            max: [7, 0, 7],
          },
        },
        fields: ["occupancy"],
        limits: {
          maxElements: 256,
          maxPartitions: 8,
          maxSnapshotBytes: 65_536,
          maxResultBytes: 65_536,
          timeoutMs: 1_000,
        },
      },
      { scope: { type: "global" }, spatialScope: scope }
    );
    assert.equal(read.snapshot.elements.length, 64);
    const materials = new Set(
      read.snapshot.elements.map((element) => element.material)
    );
    assert.ok(materials.has("cell.open"));
    assert.ok(materials.has("cell.solid"));
    assert.equal(read.snapshot.coverage.complete, true);
  });

  it("rejects malformed connections", async () => {
    const module = createGridworldAdapterModule();
    const cases = [
      { name: "null", connection: null },
      { name: "array", connection: [] },
      { name: "unknown field", connection: { unknown: true } },
      { name: "string seed", connection: { seed: "0" } },
      { name: "oversized token count", connection: { tokenCount: 99 } },
      { name: "unknown fault", connection: { fault: "explode" } },
      { name: "negative delay", connection: { operationDelayMs: -1 } },
      { name: "fractional delay", connection: { operationDelayMs: 1.5 } },
      { name: "oversized delay", connection: { operationDelayMs: 60_001 } },
    ];
    for (const { name, connection } of cases) {
      await assert.rejects(
        module.createHost({
          connection,
          dataDir: "unused",
          worldIdentity: { worldKey: "w", worldId: "w", generation: "g" },
          baseImplementations: { entries: [] },
        }),
        name
      );
    }
  });

  it("handles an omitted connection and initial context", async () => {
    const module = createGridworldAdapterModule();
    const host = (await module.createHost({
      connection: undefined,
      dataDir: "unused",
      worldIdentity: { worldKey: "w", worldId: "w", generation: "g" },
      baseImplementations: { entries: createGridworldImplementations(identityFor) },
    })) as GridworldHost;
    assert.deepEqual(module.capabilities.unsupported, ["clock"]);
    const lease = host.openLease(BINDING);
    assert.deepEqual(lease.skillAdapterPort.binding, BINDING);
    const context = await lease.gameAdapterPort.getInitialContext?.();
    assert.equal(context?.capabilities?.length, 4);
    assert.match(context?.summary ?? "", /no game clock/i);
    assert.equal(
      lease.gameAdapterPort.manifest.capabilities.includes("clock"),
      false
    );
    await lease.gameAdapterPort.shutdown?.();
    await lease.skillAdapterPort.settleEffect?.({
      operationId: "op",
      reserved: [],
      consumed: [],
      outcome: "completed",
    });
  });

  it("reports an unknown implementation and an unbound catalog entry", async () => {
    const foreign = {
      registrationId: "foreign",
      providerRegistrationRevision: "1",
      bindingKey: "gridworld/base/unknown",
      implementationId: "gridworld.base.unknown",
      implementationVersion: "1.0.0",
    };
    const host = (await createHost(undefined, [
      {
        identity: foreign,
        async invoke() {
          throw new Error("not bound");
        },
      },
    ])).host;
    const lease = host.openLease(BINDING);
    const implementation = await lease.skillAdapterPort.getBaseImplementation(foreign);
    assert.ok(implementation !== null);
    const result = await implementation.invoke({
      operationId: "op-unknown",
      implementation: foreign,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(result.status, "failed");
    assert.equal(result.error?.code, "unknown_implementation");
    const unbound = createGridworldImplementations(identityFor)[0]!;
    await assert.rejects(() =>
      unbound.invoke({
        operationId: "op-unbound",
        implementation: unbound.identity,
        inputs: {},
        reservedEffects: [],
      })
    );
  });

  it("drops when more than one token is held", async () => {
    const { host, lease } = await createHost();
    assert.equal(
      (await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.pick, { item: GRIDWORLD_ITEM })).status,
      "completed"
    );
    for (const target of ["east", "east", "east", "south", "south"]) {
      assert.equal(
        (await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, { target })).status,
        "completed"
      );
    }
    assert.equal(
      (await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.pick, { item: GRIDWORLD_ITEM })).status,
      "completed"
    );
    const dropped = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.drop, {
      item: GRIDWORLD_ITEM,
    });
    assert.deepEqual(dropped.output, { item: GRIDWORLD_ITEM, count: 1 });
  });

  it("returns null for malformed events", async () => {
    const { host } = await createHost();
    const normalize = host.eventSource!.createNormalizer("session-1").normalize;
    assert.equal(normalize(null), null);
    assert.equal(normalize({ type: "entity_entered" }), null);
    const signal = normalize({ type: "item_changed", summary: "fact" });
    assert.ok(signal !== null && !Array.isArray(signal));
    if (signal !== null && !Array.isArray(signal)) {
      assert.equal(signal.sequence, undefined);
      assert.equal(signal.sourceEpoch, undefined);
    }
  });

  it("applies a connection-level fault", async () => {
    const { host, lease } = await createHost({ fault: "failed" });
    const result = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(result.status, "failed");
  });

  it("simulates operation latency without changing the outcome", async () => {
    const { host, lease } = await createHost({
      seed: 0,
      tokenCount: 2,
      operationDelayMs: 30,
    });
    const started = Date.now();
    const result = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(result.status, "completed");
    assert.ok(Date.now() - started >= 25);

    const controller = new AbortController();
    const pending = invoke(
      host,
      lease,
      GRIDWORLD_BASE_BINDINGS.move,
      { target: "east" },
      { operationId: "op-delayed-cancel", signal: controller.signal }
    );
    setTimeout(() => controller.abort(), 5);
    assert.equal((await pending).status, "cancelled");
  });

  it("reads an empty progress page", async () => {
    const { host, lease } = await createHost();
    const controller = new AbortController();
    controller.abort();
    await invoke(
      host,
      lease,
      GRIDWORLD_BASE_BINDINGS.move,
      { target: "east" },
      { operationId: "op-empty", signal: controller.signal }
    );
    const page = await lease.skillAdapterPort.readOperationProgress?.({
      operationId: "op-empty",
    });
    assert.equal(page?.kind, "page");
    if (page?.kind === "page") {
      assert.equal(page.page.firstRetainedSequence, null);
      assert.equal(page.page.latestSequence, 0);
      assert.equal(page.page.events.length, 0);
    }
  });

  it("validates spatial dependency refs", async () => {
    const { host } = await createHost();
    const scope = mapL3SpatialScope(
      {
        packageId: "ludens.gridworld",
        adapterId: GRIDWORLD_ADAPTER_ID,
        gameId: GRIDWORLD_GAME_ID,
        worldKey: "world-1",
        worldId: "world-1",
        generation: "gen-1",
        environmentBindingId: "binding-1",
        sourceId: GRIDWORLD_EVENT_SOURCE_ID,
        sourceEpoch: "epoch-gridworld-1",
      },
      { sourceProviderId: "gridworld.spatial", allowDefaultGeneration: true },
      GRIDWORLD_SPATIAL_SPACE
    );
    const result = await host.spatialFacts!.validateRefs(
      {
        scope,
        dependencies: [
          { kind: "partition", id: "s:0:0:0", version: "r0" },
          { kind: "partition", id: "s:1:0:0" },
          { kind: "space", id: "grid" },
        ],
      },
      { scope: { type: "global" }, spatialScope: scope }
    );
    assert.equal(result.results.length, 3);
    assert.equal(result.results[0]?.status, "unchanged");
    assert.equal(result.results[1]?.status, "unavailable");
  });

  it("rejects execution while shut down and reopens a new lease", async () => {
    const { host, lease } = await createHost();
    const observations: WorldObservationBatch[] = [];
    host.subscribeObservations?.((batch) => observations.push(batch));
    await host.shutdown();
    assert.equal(host.readHealth().state, "disconnected");
    assert.equal(observations.length, 1);
    const rejected = await invoke(host, lease, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(rejected.status, "failed");
    assert.equal(rejected.error?.code, "host_shutdown");
    const reopened = host.openLease(BINDING);
    assert.equal(host.readHealth().state, "ready");
    const moved = await invoke(host, reopened, GRIDWORLD_BASE_BINDINGS.move, {
      target: "east",
    });
    assert.equal(moved.status, "completed");
  });
});

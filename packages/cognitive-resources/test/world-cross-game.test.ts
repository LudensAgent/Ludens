/**
 * Cross-game contract consumers over the same World Model.
 *
 * One consumer uses stable entity ids with native identity; the other uses
 * object/node ids in an event-style world with no coordinates. Both prove the
 * model does not require Minecraft blocks, Vec3, voxel/chunk/dimension or
 * inventory concepts. These are repository-native consumers, not real game
 * Adapters.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  worldSubjectId,
  type WorldEntityRef,
  type WorldModelCallContext,
  type WorldObjectRef,
} from "@ludensagent/cognitive-resources/world";
import {
  assertion,
  batch,
  setup,
  SUBJECT,
  WORLD,
} from "./world-test-helpers.ts";

const CROSS_CONTEXT: WorldModelCallContext = {
  scope: { type: "agent", agentId: "agent:cross-game" },
  actorId: "agent-1",
};

const NODE_WORLD = {
  worldId: "node-world",
  generation: "epoch-1",
  adapterId: "adapter:graph",
} as const;

const NODE_SUBJECT: WorldObjectRef = {
  kind: "object",
  worldId: "node-world",
  generation: "epoch-1",
  objectId: "node-7",
};

test("entity and object/event worlds share the contract without spatial assumptions", async () => {
  const { provider } = setup();

  await provider.ingest(batch([assertion()]), CROSS_CONTEXT);
  const entityCurrent = await provider.getCurrent(
    { world: WORLD },
    CROSS_CONTEXT,
  );
  assert.equal(entityCurrent.items[0]?.subject.kind, "entity");

  await provider.ingest(
    {
      world: NODE_WORLD,
      cursor: "node-cursor",
      observations: [
        assertion({
          observationId: "node-status",
          world: NODE_WORLD,
          subject: NODE_SUBJECT,
          property: { namespace: "topology", name: "status" },
          origin: "reported",
          observedAt: 2_000,
          recordedAt: 2_000,
          source: {
            kind: "adapter_report",
            recordedAt: 2_000,
            sourceId: "adapter:graph",
          },
          value: { type: "string", value: "linked" },
        }),
      ],
    },
    CROSS_CONTEXT,
  );

  const nodeCurrent = await provider.getCurrent(
    { world: NODE_WORLD },
    CROSS_CONTEXT,
  );
  assert.equal(nodeCurrent.items.length, 1);
  assert.equal(nodeCurrent.items[0]?.subject.kind, "object");
  assert.equal(nodeCurrent.items[0]?.property.name, "status");
  const nodeState = nodeCurrent.items[0]?.state;
  assert.equal(nodeState?.status, "known");
  if (nodeState?.status !== "known" || nodeState.value.type !== "string") {
    assert.fail("node status must be a known string");
  }
  assert.equal(nodeState.value.value, "linked");

  const nodeChanges = await provider.getChanges(
    { world: NODE_WORLD },
    CROSS_CONTEXT,
  );
  assert.equal(nodeChanges.changes.length, 1);
  assert.equal(nodeChanges.changes[0]?.subject.kind, "object");

  const nodeUnknowns = await provider.getUnknowns(
    {
      world: NODE_WORLD,
      subjects: [NODE_SUBJECT],
      properties: [{ namespace: "topology", name: "weight" }],
    },
    CROSS_CONTEXT,
  );
  assert.equal(nodeUnknowns.items.length, 1);
  assert.equal(nodeUnknowns.items[0]?.property?.name, "weight");
  await provider.close?.();
});

test("reused native entity ids do not merge distinct entity ids", async () => {
  const { provider } = setup();
  const nativeIdentity = {
    adapterId: "adapter:fixture",
    nativeEntityId: "mob-42",
    idStability: "session",
  } as const;
  const instanceA: WorldEntityRef = {
    ...SUBJECT,
    entityId: "mob-instance-a",
    nativeIdentity,
  };
  const instanceB: WorldEntityRef = {
    ...SUBJECT,
    entityId: "mob-instance-b",
    nativeIdentity,
  };

  await provider.ingest(
    batch([
      assertion({
        observationId: "instance-a",
        subject: instanceA,
        value: { type: "number", value: 10 },
      }),
      assertion({
        observationId: "instance-b",
        subject: instanceB,
        value: { type: "number", value: 20 },
      }),
    ]),
    CROSS_CONTEXT,
  );

  const current = await provider.getCurrent(
    { world: WORLD, subjects: [instanceA, instanceB] },
    CROSS_CONTEXT,
  );
  assert.equal(current.items.length, 2);
  const values = new Map(
    current.items.map((item) => [
      worldSubjectId(item.subject),
      item.state.status === "known" ? item.state.value : undefined,
    ]),
  );
  assert.deepEqual(values.get("mob-instance-a"), {
    type: "number",
    value: 10,
  });
  assert.deepEqual(values.get("mob-instance-b"), {
    type: "number",
    value: 20,
  });

  const entityA = await provider.getEntity(
    { world: WORLD, entity: instanceA },
    CROSS_CONTEXT,
  );
  assert.equal(entityA?.items.length, 1);
  assert.equal(entityA.items[0]?.subject.kind, "entity");
  assert.equal(
    entityA.items[0]?.subject.kind === "entity"
      ? entityA.items[0].subject.entityId
      : undefined,
    "mob-instance-a",
  );
  await provider.close?.();
});

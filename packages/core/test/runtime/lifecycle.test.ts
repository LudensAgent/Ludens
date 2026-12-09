import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createFileWakeupDeliveryStore } from "@ludensagent/core/events/file-wakeup-delivery-store.ts";
import type { GameSignal } from "@ludensagent/core/events/types.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { createInMemorySessionLeaseStore } from "@ludensagent/core/session/lease.ts";
import {
  createFakeProvider,
  textResponse,
} from "../agent/helpers.ts";
import {
  createRuntimeHarness,
  readSessionRecords,
  waitFor,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

function signal(sessionId: string, id: string): GameSignal {
  return {
    id,
    sessionId,
    gameId: "game_1",
    source: "adapter_1",
    category: "world",
    type: "entity_spotted",
    urgency: "high",
    summary: "A wolf is visible.",
    timestamp: 1_000,
    payload: { entityId: "wolf_1" },
    evidence: { source: "direct_observation" },
  };
}

test("F3 lifecycle survives wakeup, shutdown, lease handoff and restore", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-f3-lifecycle-"));
  const leaseStore = createInMemorySessionLeaseStore();
  const provider = createFakeProvider([textResponse("noted")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
    lease: { store: leaseStore },
  });
  const runtimeA = createMindRuntimeInst(harness.options);
  let runtimeB: ReturnType<typeof createMindRuntimeInst> | undefined;
  try {
    const session = await runtimeA.createSession({
      worldSessionId: "world_f3_lifecycle",
    });
    const leaseBefore = await leaseStore.inspect(session.id);
    assert.equal(leaseBefore?.fencingToken, 1);
    const processed = await runtimeA.publishEvent({
      signal: signal(session.id, "evt_f3_lifecycle"),
    });
    assert.equal(processed.wakeup?.started, true);
    await waitFor(async () => {
      const records = await readSessionRecords(
        harness.storage,
        session.id
      );
      return records.turns[0]?.status === "completed";
    }, "wakeup completion");

    const shutdown = await runtimeA.shutdown();
    assert.equal(shutdown.status, "completed");
    assert.equal(await leaseStore.inspect(session.id), null);

    runtimeB = createMindRuntimeInst({
      ...harness.options,
      model: createFakeProvider([]),
      events: {
        wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
      },
      lease: { store: leaseStore },
    });
    const restored = await runtimeB.restoreSession(session.id);
    assert.equal(restored.ready, true);
    assert.equal(restored.wakeupRecovery?.delivered, 1);
    assert.deepEqual(
      restored.recovery.stages.map((stage) => stage.name),
      [
        "lease",
        "session",
        "adapter",
        "execution",
        "subagent",
        "wakeup",
        "notice",
        "reasoning",
      ]
    );
    const leaseAfter = await leaseStore.inspect(session.id);
    assert.notEqual(leaseAfter?.ownerId, undefined);
    assert.notEqual(leaseAfter?.ownerId, leaseBefore?.ownerId);
    assert.equal(
      leaseAfter?.fencingToken,
      (leaseBefore?.fencingToken ?? 0) + 1
    );

    const before = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(before.turns.length, 1);
    assert.equal(before.runs.length, 1);
    assert.equal(provider.requests.length, 1);

    const duplicate = await runtimeB.publishEvent({
      signal: signal(session.id, "evt_f3_lifecycle"),
    });
    assert.equal(duplicate.wakeup?.started, true);
    const after = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(after.turns.length, 1);
    assert.equal(after.runs.length, 1);
    assert.equal(provider.requests.length, 1);

    await runtimeB.closeSession(session.id);
    assert.equal(await leaseStore.inspect(session.id), null);
  } finally {
    await runtimeA.shutdown().catch(() => undefined);
    await runtimeB?.shutdown().catch(() => undefined);
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

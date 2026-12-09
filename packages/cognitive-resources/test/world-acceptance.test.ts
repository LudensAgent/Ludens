import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  createWorldModelProvider,
  worldObservationFromExecutionResult,
  type WorldModelCallContext,
} from "@ludensagent/cognitive-resources/world";
import { createInMemoryWorldStore } from "@ludensagent/cognitive-resources/world/in-memory";
import type { WorldFactAddress } from "@ludensagent/cognitive-resources/world/ports";
import {
  activeCount,
  ADDRESS,
  assertion,
  batch,
  findObservation,
  PARTITION,
  PROPERTY,
  projection,
  retraction,
  setup,
  SUBJECT,
  WORLD,
  WORLD_CONTEXT,
} from "./world-test-helpers.ts";

test("duplicate observations are accepted once and keep the revision", async () => {
  const { store, provider } = setup();
  const first = await provider.ingest(
    batch([assertion()]),
    WORLD_CONTEXT,
  );
  assert.equal(first.results[0]?.status, "accepted");
  assert.equal(first.results[0]?.revision, "r1");
  assert.equal(first.revision, "r1");
  assert.equal(first.diagnostics.completeness, "complete");

  const second = await provider.ingest(
    batch([assertion()]),
    WORLD_CONTEXT,
  );
  assert.equal(second.results[0]?.status, "duplicate");
  assert.equal(second.results[0]?.revision, undefined);
  assert.equal(second.revision, "r1");
  assert.equal(await activeCount(store), 1);

  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "number",
      value: 20,
      unit: "hp",
    });
    assert.equal(state.state.origin, "observed");
  }
});

test("idempotency key replay is duplicate and reuse with a new payload is rejected", async () => {
  const { provider } = setup();
  const first = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-1",
        idempotencyKey: "idem-1",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(first.results[0]?.status, "accepted");

  const replay = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-2",
        idempotencyKey: "idem-1",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(replay.results[0]?.status, "duplicate");

  const conflict = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-3",
        idempotencyKey: "idem-1",
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(conflict.results[0]?.status, "rejected");
  assert.equal(
    conflict.results[0]?.issue?.code,
    "idempotency_key_conflict",
  );
});

test("reusing an observation id with a different payload is rejected", async () => {
  const { provider } = setup();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const conflict = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-1",
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(conflict.results[0]?.status, "rejected");
  assert.equal(
    conflict.results[0]?.issue?.code,
    "observation_id_conflict",
  );
});

test("late source sequence is retained as history without replacing current", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([assertion({ sourceSequence: 10 })]),
    WORLD_CONTEXT,
  );

  const duplicate = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-duplicate",
        sourceSequence: 10,
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(duplicate.results[0]?.status, "duplicate");

  const late = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-late",
        sourceSequence: 9,
        value: { type: "number", value: 10 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(late.results[0]?.status, "late");

  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "number",
      value: 20,
      unit: "hp",
    });
  }
  const lateRecord = await findObservation(store, "obs-late");
  assert.equal(lateRecord?.active, false);
  assert.equal(lateRecord?.late, true);
  assert.equal(await activeCount(store), 1);
});

test("same source sequence with a different value is rejected", async () => {
  const { provider } = setup();
  await provider.ingest(
    batch([assertion({ sourceSequence: 10 })]),
    WORLD_CONTEXT,
  );
  const conflict = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-conflict",
        sourceSequence: 10,
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(conflict.results[0]?.status, "rejected");
  assert.equal(
    conflict.results[0]?.issue?.code,
    "source_sequence_conflict",
  );

  const newer = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-newer",
        sourceSequence: 11,
        value: { type: "number", value: 22 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(newer.results[0]?.status, "accepted");
});

test("cross-source conflicts retain assertions and resolve with evidence", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-a",
        origin: "reported",
        sourceRevision: "rev-a",
        sourceSequence: 1,
        applicability: { validFrom: 900 },
        source: {
          kind: "adapter_report",
          recordedAt: 1_001,
          sourceId: "adapter:a",
        },
        value: { type: "number", value: 12 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-b",
        origin: "reported",
        observedAt: 1_002,
        recordedAt: 1_002,
        sourceRevision: "rev-b",
        sourceSequence: 2,
        applicability: { validFrom: 950 },
        source: {
          kind: "adapter_report",
          recordedAt: 1_002,
          sourceId: "adapter:b",
        },
        value: { type: "number", value: 10 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const conflict = await projection(store);
  assert.equal(conflict?.state.status, "conflict");
  if (conflict?.state.status === "conflict") {
    assert.equal(conflict.state.assertions.length, 2);
    const first = conflict.state.assertions.find(
      (item) => item.observationId === "obs-a",
    );
    assert.equal(first?.sourceKind, "adapter_report");
    assert.equal(first?.sourceRevision, "rev-a");
    assert.equal(first?.sourceSequence, 1);
    assert.equal(first?.applicability?.validFrom, 900);
  }

  const resolved = await provider.ingest(
    batch([
      retraction({
        observationId: "obs-retract-b",
        targetObservationId: "obs-b",
        origin: "reported",
        source: {
          kind: "adapter_report",
          recordedAt: 1_003,
          sourceId: "adapter:b",
        },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(resolved.results[0]?.status, "accepted");

  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "number",
      value: 12,
    });
  }
});

test("explicit supersede keeps the old assertion as history", async () => {
  const { store, provider } = setup();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const superseded = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-2",
        observedAt: 1_002,
        recordedAt: 1_002,
        supersedesObservationId: "obs-1",
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(superseded.results[0]?.status, "accepted");

  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "number",
      value: 21,
    });
  }
  const old = await findObservation(store, "obs-1");
  assert.equal(old?.active, false);
  assert.equal(old?.supersededBy, "obs-2");
  assert.equal(await activeCount(store), 1);

  const changes = await store.transaction((tx) =>
    tx.listChanges({ partition: PARTITION, limit: 10 }),
  );
  assert.equal(
    changes.changes.some(
      (change) => change.kind === "assertion_superseded",
    ),
    true,
  );
});

test("retraction reports unknown with last-known, never a false value", async () => {
  const { store, provider } = setup();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const result = await provider.ingest(
    batch([retraction()]),
    WORLD_CONTEXT,
  );
  assert.equal(result.results[0]?.status, "accepted");

  const state = await projection(store);
  assert.equal(state?.state.status, "unknown");
  if (state?.state.status === "unknown") {
    assert.equal(state.state.reason, "all_assertions_inactive");
    assert.deepEqual(state.state.lastKnown, {
      type: "number",
      value: 20,
      unit: "hp",
    });
  }
  const target = await findObservation(store, "obs-1");
  assert.equal(target?.active, false);
  const retractionRecord = await findObservation(
    store,
    "obs-retract-1",
  );
  assert.equal(retractionRecord?.active, false);

  const changes = await store.transaction((tx) =>
    tx.listChanges({ partition: PARTITION, limit: 10 }),
  );
  assert.equal(
    changes.changes.some(
      (change) => change.kind === "assertion_retracted",
    ),
    true,
  );
});

test("partial batch reports per-item results and does not advance the cursor", async () => {
  const { store, provider } = setup();
  const result = await provider.ingest(
    batch(
      [
        assertion(),
        retraction({
          observationId: "obs-retract-missing",
          targetObservationId: "missing",
        }),
      ],
      { cursor: "cursor-1" },
    ),
    WORLD_CONTEXT,
  );

  assert.deepEqual(
    result.results.map((item) => item.status),
    ["accepted", "rejected"],
  );
  assert.equal(result.diagnostics.completeness, "partial");
  assert.equal(
    result.diagnostics.issues[0]?.code,
    "target_not_found",
  );
  assert.equal(result.nextCursor, undefined);
  assert.equal(result.diagnostics.nextCursor, undefined);
  assert.notEqual(await findObservation(store, "obs-1"), null);

  const cursor = await store.transaction((tx) =>
    tx.getSourceCursor(PARTITION, "adapter:fixture"),
  );
  assert.equal(cursor, undefined);
});

test("world and agent scopes are isolated and keep separate projections", async () => {
  const { store, provider } = setup();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);

  const otherWorldAddress: WorldFactAddress = {
    ...ADDRESS,
    worldId: "world-2",
  };
  assert.equal(await projection(store, otherWorldAddress), null);

  const agentContext: WorldModelCallContext = {
    scope: { type: "agent", agentId: "agent-1" },
    actorId: "agent-1",
  };
  const agentAddress: WorldFactAddress = {
    ...ADDRESS,
    scope: { type: "agent", agentId: "agent-1" },
  };
  const agentResult = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-agent",
        value: { type: "number", value: 30 },
      }),
    ]),
    agentContext,
  );
  assert.equal(agentResult.results[0]?.status, "accepted");

  const worldState = await projection(store);
  const agentState = await projection(store, agentAddress);
  assert.equal(worldState?.state.status, "known");
  assert.equal(agentState?.state.status, "known");
  if (worldState?.state.status === "known") {
    assert.deepEqual(worldState.state.value, {
      type: "number",
      value: 20,
      unit: "hp",
    });
  }
  if (agentState?.state.status === "known") {
    assert.deepEqual(agentState.state.value, {
      type: "number",
      value: 30,
    });
  }

  const sessionContext: WorldModelCallContext = {
    scope: { type: "session", sessionId: "session-1" },
  };
  const sessionAddress: WorldFactAddress = {
    ...ADDRESS,
    scope: { type: "session", sessionId: "session-1" },
  };
  const sessionResult = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-session",
        value: { type: "number", value: 40 },
      }),
    ]),
    sessionContext,
  );
  assert.equal(sessionResult.results[0]?.status, "accepted");
  const sessionState = await projection(store, sessionAddress);
  assert.equal(sessionState?.state.status, "known");
  if (sessionState?.state.status === "known") {
    assert.deepEqual(sessionState.state.value, {
      type: "number",
      value: 40,
    });
  }
  assert.equal((await projection(store))?.state.status, "known");
  assert.equal(
    (await projection(store, agentAddress))?.state.status,
    "known",
  );

  await assert.rejects(
    () =>
      provider.ingest(batch([assertion()]), {
        scope: { type: "world", worldId: "world-2" },
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "permission_denied",
  );
});

test("cancellation rejects the ingest without writing state", async () => {
  const { store, provider } = setup();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () =>
      provider.ingest(batch([assertion()]), {
        ...WORLD_CONTEXT,
        signal: controller.signal,
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "cancelled",
  );
  assert.equal(await projection(store), null);
});

test("bounded batch rejects more than the configured observation count", async () => {
  const { provider } = setup();
  const observations = Array.from({ length: 257 }, (_, index) =>
    assertion({ observationId: `obs-${index}` }),
  );
  await assert.rejects(
    () => provider.ingest(batch(observations), WORLD_CONTEXT),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
});

test("execution result evidence is reported and never infers success", async () => {
  const { store, provider } = setup();
  const failed = worldObservationFromExecutionResult({
    observationId: "exec-obs-1",
    world: WORLD,
    subject: SUBJECT,
    property: PROPERTY,
    value: { type: "boolean", value: false },
    evidence: {
      executionId: "exec-1",
      status: "failed",
      effect: "did_not_occur",
      capability: "fixture:place",
      observedAt: 1_000,
    },
    recordedAt: 1_001,
  });
  assert.equal(failed.origin, "reported");
  assert.equal(failed.source.kind, "execution_result");

  const result = await provider.ingest(
    batch([failed]),
    WORLD_CONTEXT,
  );
  assert.equal(result.results[0]?.status, "accepted");

  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "boolean",
      value: false,
    });
    assert.equal(state.state.origin, "reported");
  }
});

test("same-batch drafts can be superseded, retracted and deduplicated", async () => {
  const { store, provider } = setup();
  const result = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-1",
        value: { type: "number", value: 20 },
      }),
      assertion({
        observationId: "obs-2",
        value: { type: "number", value: 21 },
        observedAt: 1_002,
        recordedAt: 1_002,
        supersedesObservationId: "obs-1",
      }),
      retraction({
        observationId: "obs-r",
        targetObservationId: "obs-2",
        observedAt: 1_003,
        recordedAt: 1_003,
      }),
      assertion({
        observationId: "obs-1",
        value: { type: "number", value: 20 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.deepEqual(
    result.results.map((item) => item.status),
    ["accepted", "accepted", "accepted", "duplicate"],
  );
  assert.equal(result.revision, "r0");
  assert.equal((await findObservation(store, "obs-1"))?.active, false);
  assert.equal((await findObservation(store, "obs-2"))?.active, false);

  const state = await projection(store);
  assert.equal(state?.state.status, "unknown");
  if (state?.state.status === "unknown") {
    assert.deepEqual(state.state.lastKnown, {
      type: "number",
      value: 21,
    });
  }
  const changes = await store.transaction((tx) =>
    tx.listChanges({ partition: PARTITION, limit: 10 }),
  );
  assert.equal(changes.changes.length, 0);
});

test("observation ids cannot move across scope or world", async () => {
  const { provider } = setup();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const agentContext: WorldModelCallContext = {
    scope: { type: "agent", agentId: "agent-1" },
  };
  const result = await provider.ingest(
    batch([assertion()]),
    agentContext,
  );
  assert.equal(result.results[0]?.status, "rejected");
  assert.equal(
    result.results[0]?.issue?.code,
    "observation_id_conflict",
  );
});

test("retraction validates target identity and kind", async () => {
  const { provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-health",
        property: { namespace: "fixture", name: "health" },
      }),
      assertion({
        observationId: "obs-mana",
        property: { namespace: "fixture", name: "mana" },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const mismatch = await provider.ingest(
    batch([
      retraction({
        observationId: "ret-mismatch",
        targetObservationId: "obs-mana",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(mismatch.results[0]?.issue?.code, "target_mismatch");

  const first = await provider.ingest(
    batch([
      retraction({
        observationId: "ret-1",
        targetObservationId: "obs-health",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(first.results[0]?.status, "accepted");

  const notAssertion = await provider.ingest(
    batch([
      retraction({
        observationId: "ret-2",
        targetObservationId: "ret-1",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    notAssertion.results[0]?.issue?.code,
    "target_not_assertion",
  );

  const repeated = await provider.ingest(
    batch([
      retraction({
        observationId: "ret-3",
        targetObservationId: "obs-health",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(repeated.results[0]?.status, "accepted");
  assert.equal(repeated.results[0]?.revision, undefined);
});

test("retraction replay with an idempotency key is duplicate", async () => {
  const { provider } = setup();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const first = await provider.ingest(
    batch([
      retraction({
        observationId: "ret-1",
        idempotencyKey: "ret-idem",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(first.results[0]?.status, "accepted");
  const replay = await provider.ingest(
    batch([
      retraction({
        observationId: "ret-2",
        idempotencyKey: "ret-idem",
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(replay.results[0]?.status, "duplicate");
});

test("same-source timestamps order late, duplicate and supersede", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-10",
        observedAt: 1_000,
        recordedAt: 1_000,
      }),
    ]),
    WORLD_CONTEXT,
  );

  const sameTimeSameValue = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-same",
        observedAt: 1_000,
        recordedAt: 1_001,
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(sameTimeSameValue.results[0]?.status, "duplicate");

  const sameTimeDifferent = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-diff",
        observedAt: 1_000,
        recordedAt: 1_001,
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    sameTimeDifferent.results[0]?.issue?.code,
    "source_time_conflict",
  );

  const late = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-late",
        observedAt: 900,
        recordedAt: 1_001,
        value: { type: "number", value: 10 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(late.results[0]?.status, "late");

  const newer = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-new",
        observedAt: 1_100,
        recordedAt: 1_100,
        value: { type: "number", value: 22 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(newer.results[0]?.status, "accepted");
  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "number",
      value: 22,
    });
  }
});

test("a late observation cannot supersede a newer assertion", async () => {
  const { provider } = setup();
  await provider.ingest(
    batch([assertion({ observationId: "obs-10", sourceSequence: 10 })]),
    WORLD_CONTEXT,
  );
  const result = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-late",
        sourceSequence: 9,
        supersedesObservationId: "obs-10",
        value: { type: "number", value: 10 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    result.results[0]?.issue?.code,
    "late_supersede_conflict",
  );
});

test("supersede validates target existence, address and kind", async () => {
  const { provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-health",
        property: { namespace: "fixture", name: "health" },
      }),
      assertion({
        observationId: "obs-mana",
        property: { namespace: "fixture", name: "mana" },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const missing = await provider.ingest(
    batch([
      assertion({
        observationId: "sup-missing",
        observedAt: 2_000,
        recordedAt: 2_000,
        supersedesObservationId: "missing",
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    missing.results[0]?.issue?.code,
    "supersede_target_not_found",
  );

  const mismatch = await provider.ingest(
    batch([
      assertion({
        observationId: "sup-mismatch",
        observedAt: 2_000,
        recordedAt: 2_000,
        supersedesObservationId: "obs-mana",
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    mismatch.results[0]?.issue?.code,
    "supersede_target_mismatch",
  );

  await provider.ingest(
    batch([
      retraction({
        observationId: "ret-1",
        targetObservationId: "obs-health",
      }),
    ]),
    WORLD_CONTEXT,
  );
  const notAssertion = await provider.ingest(
    batch([
      assertion({
        observationId: "sup-ret",
        observedAt: 2_000,
        recordedAt: 2_000,
        supersedesObservationId: "ret-1",
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    notAssertion.results[0]?.issue?.code,
    "supersede_target_not_assertion",
  );
});

test("observation id and idempotency key cannot point at different assertions", async () => {
  const { provider } = setup();
  const result = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-a",
        idempotencyKey: "key-a",
        value: { type: "number", value: 10 },
      }),
      assertion({
        observationId: "obs-b",
        idempotencyKey: "key-b",
        observedAt: 1_001,
        recordedAt: 1_001,
        value: { type: "number", value: 11 },
      }),
      assertion({
        observationId: "obs-a",
        idempotencyKey: "key-b",
        observedAt: 1_002,
        recordedAt: 1_002,
        value: { type: "number", value: 12 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    result.results[2]?.issue?.code,
    "observation_conflict",
  );
});

test("a corroborating same-source assertion without order creates no change", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-1",
        observedAt: undefined,
        assertedAt: undefined,
        recordedAt: 1_001,
      }),
    ]),
    WORLD_CONTEXT,
  );
  const result = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-0",
        observedAt: undefined,
        assertedAt: undefined,
        recordedAt: 1_001,
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(result.results[0]?.status, "accepted");
  assert.equal(result.results[0]?.revision, undefined);
  assert.equal(result.revision, "r1");
  const changes = await store.transaction((tx) =>
    tx.listChanges({ partition: PARTITION, limit: 10 }),
  );
  assert.equal(changes.changes.length, 1);
  assert.equal(await activeCount(store), 2);
});

test("change events retain coalesced evidence refs", async () => {
  const { store, provider } = setup();
  const evidence = (id: string) => ({
    id,
    source: {
      providerId: "adapter:fixture",
      resourceType: "evidence",
      resourceId: id,
    },
    relation: "supports" as const,
  });
  const result = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-1",
        evidenceRefs: [evidence("e1")],
        value: { type: "number", value: 20 },
      }),
      assertion({
        observationId: "obs-2",
        observedAt: 1_002,
        recordedAt: 1_002,
        evidenceRefs: [evidence("e2")],
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.deepEqual(
    result.results.map((item) => item.status),
    ["accepted", "accepted"],
  );

  const changes = await store.transaction((tx) =>
    tx.listChanges({ partition: PARTITION, limit: 10 }),
  );
  assert.equal(changes.changes.length, 1);
  assert.deepEqual(
    changes.changes[0]?.evidenceRefs.map((item) => item.id).sort(),
    ["e1", "e2"],
  );
});

test("superseding an already inactive draft is a no-op", async () => {
  const { store, provider } = setup();
  const result = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-1",
        value: { type: "number", value: 20 },
      }),
      assertion({
        observationId: "obs-2",
        observedAt: 1_002,
        recordedAt: 1_002,
        supersedesObservationId: "obs-1",
        value: { type: "number", value: 21 },
      }),
      assertion({
        observationId: "obs-3",
        observedAt: 1_003,
        recordedAt: 1_003,
        supersedesObservationId: "obs-1",
        value: { type: "number", value: 22 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.deepEqual(
    result.results.map((item) => item.status),
    ["accepted", "accepted", "accepted"],
  );
  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "number",
      value: 22,
    });
  }
  assert.equal(await activeCount(store), 1);
});

test("observation source identity is required and can be allowlisted", async () => {
  const { provider } = setup();
  const missingSource = await provider.ingest(
    batch([
      assertion({
        observationId: "missing-source",
        source: {
          kind: "direct_observation",
          recordedAt: 1_001,
        },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    missingSource.results[0]?.issue?.code,
    "source_identity_missing",
  );

  const mismatchedSource = await provider.ingest(
    batch([
      assertion({
        observationId: "mismatched-source",
        source: {
          kind: "direct_observation",
          recordedAt: 1_001,
          sourceId: "adapter:other",
        },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    mismatchedSource.results[0]?.issue?.code,
    "source_identity_mismatch",
  );

  const trustedStore = createInMemoryWorldStore({
    providerId: "world:trusted",
  });
  const trustedProvider = createWorldModelProvider({
    store: trustedStore,
    trustedSourceIds: ["adapter:fixture"],
  });
  const untrusted = await trustedProvider.ingest(
    batch([
      assertion({
        observationId: "untrusted-source",
        origin: "reported",
        source: {
          kind: "adapter_report",
          recordedAt: 1_001,
          sourceId: "adapter:other",
        },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(
    untrusted.results[0]?.issue?.code,
    "source_not_trusted",
  );
  const trusted = await trustedProvider.ingest(
    batch([assertion({ observationId: "trusted-source" })]),
    WORLD_CONTEXT,
  );
  assert.equal(trusted.results[0]?.status, "accepted");
});

test("a late observation stays historical after the newest assertion is retracted", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-10",
        sourceSequence: 10,
        value: { type: "number", value: 20 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  await provider.ingest(
    batch([
      retraction({
        observationId: "ret-10",
        targetObservationId: "obs-10",
        sourceSequence: 11,
      }),
    ]),
    WORLD_CONTEXT,
  );

  const late = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-9",
        sourceSequence: 9,
        value: { type: "number", value: 10 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(late.results[0]?.status, "late");
  assert.equal(late.results[0]?.revision, undefined);

  const state = await projection(store);
  assert.equal(state?.state.status, "unknown");
  if (state?.state.status === "unknown") {
    assert.deepEqual(state.state.lastKnown, {
      type: "number",
      value: 20,
    });
  }
  assert.equal(await activeCount(store), 0);
});

test("execution evidence and a later observation conflict without inventing success", async () => {
  const { store, provider } = setup();
  const execution = worldObservationFromExecutionResult({
    observationId: "exec-obs",
    world: WORLD,
    subject: SUBJECT,
    property: PROPERTY,
    value: { type: "boolean", value: true },
    evidence: {
      executionId: "exec-1",
      status: "completed",
      effect: "occurred",
      observedAt: 1_000,
    },
    recordedAt: 1_001,
  });
  await provider.ingest(batch([execution]), WORLD_CONTEXT);
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-after-exec",
        observedAt: 1_002,
        recordedAt: 1_002,
        value: { type: "boolean", value: false },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const state = await projection(store);
  assert.equal(state?.state.status, "conflict");
  if (state?.state.status === "conflict") {
    assert.equal(state.state.assertions.length, 2);
    assert.equal(
      state.state.assertions.some(
        (item) => item.origin === "reported",
      ),
      true,
    );
    assert.equal(
      state.state.assertions.some(
        (item) => item.origin === "observed",
      ),
      true,
    );
  }
});

test("different world generations isolate current state and history", async () => {
  const { store, provider } = setup();
  const generationTwo = {
    ...WORLD,
    generation: "gen-2",
  };
  const subjectTwo = {
    ...SUBJECT,
    generation: "gen-2",
  };
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const secondGeneration = await provider.ingest(
    {
      world: generationTwo,
      observations: [
        assertion({
          observationId: "obs-gen2",
          world: generationTwo,
          subject: subjectTwo,
          value: { type: "number", value: 30 },
        }),
      ],
    },
    WORLD_CONTEXT,
  );
  assert.equal(secondGeneration.results[0]?.status, "accepted");

  const gen1Address = ADDRESS;
  const gen2Address: WorldFactAddress = {
    scope: PARTITION.scope,
    worldId: "world-1",
    generation: "gen-2",
    subject: subjectTwo,
    property: PROPERTY,
  };
  const gen1 = await projection(store, gen1Address);
  const gen2 = await projection(store, gen2Address);
  assert.equal(gen1?.state.status, "known");
  assert.equal(gen2?.state.status, "known");
  if (gen1?.state.status === "known") {
    assert.deepEqual(gen1.state.value, {
      type: "number",
      value: 20,
      unit: "hp",
    });
  }
  if (gen2?.state.status === "known") {
    assert.deepEqual(gen2.state.value, {
      type: "number",
      value: 30,
    });
  }

  const revisions = await store.transaction((tx) => ({
    gen1: tx.getCurrentRevision(PARTITION),
    gen2: tx.getCurrentRevision({
      ...PARTITION,
      generation: "gen-2",
    }),
  }));
  assert.equal(revisions.gen1.revision, "r1");
  assert.equal(revisions.gen2.revision, "r1");
});

test("an all-duplicate batch advances the cursor without a revision change", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([assertion()], { cursor: "cursor-1" }),
    WORLD_CONTEXT,
  );
  const replay = await provider.ingest(
    batch([assertion()], { cursor: "cursor-2" }),
    WORLD_CONTEXT,
  );
  assert.equal(replay.results[0]?.status, "duplicate");
  assert.equal(replay.revision, "r1");
  assert.equal(replay.nextCursor, "cursor-2");
  const cursor = await store.transaction((tx) =>
    tx.getSourceCursor(PARTITION, "adapter:fixture"),
  );
  assert.equal(cursor, "cursor-2");
});

test("observed and asserted time dimensions are not compared", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-observed",
        observedAt: 1_000,
        assertedAt: undefined,
        recordedAt: 1_000,
        value: { type: "number", value: 20 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  const incomparable = await provider.ingest(
    batch([
      assertion({
        observationId: "obs-asserted",
        observedAt: undefined,
        assertedAt: 2_000,
        recordedAt: 1_001,
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  assert.equal(incomparable.results[0]?.status, "accepted");
  assert.equal(await activeCount(store), 2);
  const state = await projection(store);
  assert.equal(state?.state.status, "known");
  if (state?.state.status === "known") {
    assert.deepEqual(state.state.value, {
      type: "number",
      value: 21,
    });
  }
});

test("diagnostics mark truncated issues and empty batches do not advance cursors", async () => {
  const { store, provider } = setup();
  const rejected = Array.from({ length: 33 }, (_, index) =>
    retraction({
      observationId: `ret-${index}`,
      targetObservationId: `missing-${index}`,
    }),
  );
  const result = await provider.ingest(
    batch(rejected),
    WORLD_CONTEXT,
  );
  assert.equal(result.diagnostics.completeness, "partial");
  assert.equal(result.diagnostics.truncated, true);
  assert.equal(result.diagnostics.issues.length, 32);
  assert.equal(result.results.length, 33);

  const empty = await provider.ingest(
    {
      world: WORLD,
      observations: [],
      cursor: "cursor-empty",
    },
    WORLD_CONTEXT,
  );
  assert.equal(empty.nextCursor, undefined);
  assert.equal(empty.diagnostics.nextCursor, undefined);
  const cursor = await store.transaction((tx) =>
    tx.getSourceCursor(PARTITION, "adapter:fixture"),
  );
  assert.equal(cursor, undefined);
});

test("provider exposes health, bounded reads and close", async () => {
  const { store, provider } = setup();
  assert.equal((await provider.health()).status, "healthy");
  assert.equal(provider.identity.domain, "world");

  assert.equal(
    (await provider.getCurrent({ world: WORLD }, WORLD_CONTEXT))
      .items.length,
    0,
  );
  assert.equal(
    await provider.getEntity(
      { world: WORLD, entity: SUBJECT },
      WORLD_CONTEXT,
    ),
    null,
  );
  assert.equal(
    (await provider.getChanges({ world: WORLD }, WORLD_CONTEXT))
      .changes.length,
    0,
  );
  assert.equal(
    (await provider.getUnknowns({ world: WORLD }, WORLD_CONTEXT))
      .items.length,
    0,
  );
  assert.equal(
    (
      await provider.getAtRevision(
        { world: WORLD, revision: "r0" },
        WORLD_CONTEXT,
      )
    ).items.length,
    0,
  );

  await provider.close?.();
  assert.equal((await store.health()).status, "unavailable");
  await assert.rejects(
    () => provider.ingest(batch([assertion()]), WORLD_CONTEXT),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "provider_unavailable",
  );
});

test("a successful batch advances the source cursor", async () => {
  const { store, provider } = setup();
  const result = await provider.ingest(
    batch([assertion()], { cursor: "cursor-1" }),
    WORLD_CONTEXT,
  );
  assert.equal(result.nextCursor, "cursor-1");
  const cursor = await store.transaction((tx) =>
    tx.getSourceCursor(PARTITION, "adapter:fixture"),
  );
  assert.equal(cursor, "cursor-1");
});

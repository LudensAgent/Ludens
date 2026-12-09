import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  createWorldModelProvider,
  emptyWorldFreshnessPolicy,
  type WorldFreshnessRule,
  type WorldModelCallContext,
  type WorldModelProvider,
} from "@ludensagent/cognitive-resources/world";
import { createInMemoryWorldStore } from "@ludensagent/cognitive-resources/world/in-memory";
import { createSqliteWorldStore } from "@ludensagent/cognitive-resources/world-sqlite";
import { readWorldChanges } from "@ludensagent/cognitive-resources/world/read";
import type { WorldStore } from "@ludensagent/cognitive-resources/world/ports";
import {
  assertion,
  batch,
  PROPERTY,
  retraction,
  SUBJECT,
  WORLD,
  WORLD_CONTEXT,
} from "./world-test-helpers.ts";

test("current and historical world queries filter subject kinds before pagination on both stores", async (t) => {
  for (const [backend, store] of [
    ["memory", createInMemoryWorldStore({ providerId: "world:memory" })],
    ["SQLite", createSqliteWorldStore({ filePath: ":memory:" })],
  ] as const) {
    const provider = createWorldModelProvider({ store });
    t.after(() => provider.close?.());
    const depot = { kind: "object", worldId: WORLD.worldId, objectId: SUBJECT.entityId } as const;
    const first = await provider.ingest(batch([
      assertion(),
      assertion({ observationId: "depot", subject: depot }),
    ]), WORLD_CONTEXT);
    await provider.ingest(batch([assertion({ observationId: "later", subject: { ...depot, objectId: "spare" } })]), WORLD_CONTEXT);
    const query = { world: WORLD, subjectKind: "object", limit: 1 } as const;
    const page = await provider.getCurrent(query, WORLD_CONTEXT);
    assert.deepEqual(page.items.map((item) => item.subject.kind), ["object"], backend);
    assert.ok(page.nextCursor, backend);
    const next = await provider.getCurrent({ ...query, cursor: page.nextCursor }, WORLD_CONTEXT);
    assert.deepEqual(next.items.map((item) => item.subject.kind === "object" && item.subject.objectId), ["spare"], backend);
    assert.equal(next.nextCursor, undefined, backend);
    const historical = await provider.getAtRevision({ ...query, revision: first.revision }, WORLD_CONTEXT);
    assert.deepEqual(historical.items.map((item) => item.subject.kind), ["object"], backend);
    const entity = await provider.getCurrent({ world: WORLD, subjectKind: "entity", subjects: [SUBJECT] }, WORLD_CONTEXT);
    assert.deepEqual(entity.items.map((item) => item.subject.kind), ["entity"], backend);
    const mismatched = await provider.getCurrent({ ...query, subjects: [SUBJECT] }, WORLD_CONTEXT);
    assert.deepEqual(mismatched.items, [], backend);
    await assert.rejects(provider.getCurrent({ ...query, subjectKind: "unknown" as never }, WORLD_CONTEXT), /subjectKind.*entity.*object/, backend);
  }
});

test("exact property names span namespaces and intersect with other filters on both stores", async (t) => {
  for (const [backend, store] of [
    ["memory", createInMemoryWorldStore({ providerId: "world:memory" })],
    ["SQLite", createSqliteWorldStore({ filePath: ":memory:" })],
  ] as const) {
    const provider = createWorldModelProvider({ store });
    t.after(() => provider.close?.());
    const alternate = { namespace: "other", name: PROPERTY.name };
    const first = await provider.ingest(batch([
      assertion(),
      assertion({ observationId: "alternate", property: alternate }),
      assertion({ observationId: "similar", property: { ...PROPERTY, name: "healthMax" } }),
    ]), WORLD_CONTEXT);
    await provider.ingest(batch([
      assertion({ observationId: "revised", observedAt: 1_500, recordedAt: 1_500, value: { type: "number", value: 12 } }),
    ]), WORLD_CONTEXT);
    const query = { world: WORLD, propertyName: "health" };
    const current = await provider.getCurrent(query, WORLD_CONTEXT);
    assert.deepEqual(current.items.map((item) => item.property), [PROPERTY, alternate], backend);
    const exact = await provider.getCurrent({ ...query, properties: [alternate] }, WORLD_CONTEXT);
    assert.deepEqual(exact.items.map((item) => item.property), [alternate], backend);
    const historical = await provider.getAtRevision({ ...query, revision: first.revision }, WORLD_CONTEXT);
    assert.deepEqual(historical.items.map((item) => item.property), [PROPERTY, alternate], backend);
    await assert.rejects(provider.getCurrent({ ...query, propertyName: "" }, WORLD_CONTEXT), /propertyName.*non-empty/, backend);
  }
});

function setupQuery(
  options: {
    readonly now?: () => number;
    readonly rules?: readonly WorldFreshnessRule[];
  } = {},
): {
  readonly store: WorldStore;
  readonly provider: WorldModelProvider;
} {
  const store = createInMemoryWorldStore({
    providerId: "world:memory",
  });
  return {
    store,
    provider: createWorldModelProvider({
      store,
      ...(options.now === undefined ? {} : { clock: options.now }),
      ...(options.rules === undefined
        ? {}
        : { freshnessPolicy: { rules: options.rules } }),
    }),
  };
}

test("current query returns bounded state, refs and summaries", async () => {
  const { provider } = setupQuery();
  await provider.ingest(
    batch([
      assertion(),
      assertion({
        observationId: "obs-mana",
        property: { namespace: "fixture", name: "mana" },
        value: { type: "number", value: 5 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const all = await provider.getCurrent(
    { world: WORLD },
    WORLD_CONTEXT,
  );
  assert.equal(all.items.length, 2);
  assert.equal(all.summary, "2 known");
  assert.equal(all.revision, "r1");
  assert.equal(all.items[0]?.ref.resourceType, "world-state");
  assert.equal(all.items[0]?.ref.revision, "r1");

  const health = await provider.getCurrent(
    { world: WORLD, properties: [PROPERTY] },
    WORLD_CONTEXT,
  );
  assert.equal(health.items.length, 1);

  const mana = await provider.getCurrent(
    { world: WORLD, text: "mana" },
    WORLD_CONTEXT,
  );
  assert.equal(mana.items.length, 1);

  const multiWord = await provider.getCurrent(
    { world: WORLD, text: "current health status" },
    WORLD_CONTEXT,
  );
  assert.equal(multiWord.items.length, 1);
  assert.equal(multiWord.items[0]?.property.name, "health");

  const noMatch = await provider.getCurrent(
    { world: WORLD, text: "goals dreams" },
    WORLD_CONTEXT,
  );
  assert.equal(noMatch.items.length, 0);

  const firstPage = await provider.getCurrent(
    { world: WORLD, limit: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(firstPage.items.length, 1);
  assert.notEqual(firstPage.nextCursor, undefined);
  assert.equal(firstPage.diagnostics.truncated, true);
  const secondPage = await provider.getCurrent(
    {
      world: WORLD,
      limit: 1,
      cursor: firstPage.nextCursor,
    },
    WORLD_CONTEXT,
  );
  assert.equal(secondPage.items.length, 1);
  assert.equal(secondPage.nextCursor, undefined);

  const tiny = await provider.getCurrent(
    { world: WORLD, maxBytes: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(tiny.items.length, 1);
  assert.equal(tiny.diagnostics.truncated, true);

  const filtered = await provider.getCurrent(
    {
      world: WORLD,
      statuses: ["known"],
      origins: ["observed"],
      freshness: ["current"],
    },
    WORLD_CONTEXT,
  );
  assert.equal(filtered.items.length, 2);

  const beyond = await provider.getCurrent(
    { world: WORLD, cursor: "zzzz" },
    WORLD_CONTEXT,
  );
  assert.equal(beyond.items.length, 0);
});

test("freshness policy marks stale without turning the value false", async () => {
  let now = 1_200;
  const { provider } = setupQuery({
    now: () => now,
    rules: [{ property: PROPERTY, maxAgeMs: 500 }],
  });
  await provider.ingest(
    batch([
      assertion(),
      assertion({
        observationId: "obs-mana",
        property: { namespace: "fixture", name: "mana" },
        value: { type: "number", value: 5 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const current = await provider.getCurrent(
    { world: WORLD, properties: [PROPERTY] },
    WORLD_CONTEXT,
  );
  assert.equal(current.items[0]?.state.status, "known");
  if (current.items[0]?.state.status === "known") {
    assert.equal(current.items[0].state.freshness.status, "current");
  }

  now = 1_600;
  const stale = await provider.getCurrent(
    { world: WORLD, properties: [PROPERTY] },
    WORLD_CONTEXT,
  );
  assert.equal(stale.items[0]?.state.status, "stale");
  if (stale.items[0]?.state.status === "stale") {
    assert.deepEqual(stale.items[0].state.lastKnown, {
      type: "number",
      value: 20,
      unit: "hp",
    });
    assert.equal(
      stale.items[0].state.reason,
      "freshness_window_exceeded",
    );
  }

  const staleFilter = await provider.getCurrent(
    { world: WORLD, freshness: ["stale"] },
    WORLD_CONTEXT,
  );
  assert.equal(staleFilter.items.length, 1);
  assert.equal(staleFilter.diagnostics.truncated, false);
  const staleOrigins = await provider.getCurrent(
    { world: WORLD, origins: ["observed"] },
    WORLD_CONTEXT,
  );
  assert.equal(
    staleOrigins.items.some(
      (item) => item.state.status === "stale",
    ),
    true,
  );
  const currentFilter = await provider.getCurrent(
    { world: WORLD, statuses: ["known"] },
    WORLD_CONTEXT,
  );
  assert.equal(currentFilter.items.length, 1);
  assert.equal(currentFilter.items[0]?.property.name, "mana");
});

test("entity read returns current state, null or explicit unknown", async () => {
  const { provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);

  const known = await provider.getEntity(
    { world: WORLD, entity: SUBJECT },
    WORLD_CONTEXT,
  );
  assert.equal(known?.items.length, 1);
  assert.equal(known?.items[0]?.state.status, "known");

  const limited = await provider.getEntity(
    {
      world: WORLD,
      entity: SUBJECT,
      limit: 1,
      maxBytes: 10_000,
    },
    WORLD_CONTEXT,
  );
  assert.equal(limited?.items.length, 1);

  const allKnown = await provider.getUnknowns(
    { world: WORLD },
    WORLD_CONTEXT,
  );
  assert.equal(allKnown.items.length, 0);

  const missing = await provider.getEntity(
    {
      world: WORLD,
      entity: {
        kind: "entity",
        worldId: "world-1",
        generation: "gen-1",
        entityId: "nobody",
      },
    },
    WORLD_CONTEXT,
  );
  assert.equal(missing, null);

  await provider.ingest(batch([retraction()]), WORLD_CONTEXT);
  const unknown = await provider.getEntity(
    { world: WORLD, entity: SUBJECT },
    WORLD_CONTEXT,
  );
  assert.equal(unknown?.items[0]?.state.status, "unknown");
  if (unknown?.items[0]?.state.status === "unknown") {
    assert.deepEqual(unknown.items[0].state.lastKnown, {
      type: "number",
      value: 20,
      unit: "hp",
    });
  }

  const unknownFreshness = await provider.getCurrent(
    { world: WORLD, freshness: ["unknown"] },
    WORLD_CONTEXT,
  );
  assert.equal(unknownFreshness.items.length, 1);
});

test("change query filters revisions, kinds and pages", async () => {
  const { provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-2",
        observedAt: 1_002,
        recordedAt: 1_002,
        value: { type: "number", value: 21 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const all = await provider.getChanges(
    { world: WORLD },
    WORLD_CONTEXT,
  );
  assert.equal(all.changes.length, 2);
  assert.equal(all.revision, "r2");

  const afterFirst = await provider.getChanges(
    { world: WORLD, sinceRevision: "r1" },
    WORLD_CONTEXT,
  );
  assert.equal(afterFirst.changes.length, 1);

  const propertyOnly = await provider.getChanges(
    { world: WORLD, kinds: ["assertion_superseded"] },
    WORLD_CONTEXT,
  );
  assert.equal(propertyOnly.changes.length, 1);

  const firstPage = await provider.getChanges(
    { world: WORLD, limit: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(firstPage.changes.length, 1);
  assert.notEqual(firstPage.nextCursor, undefined);
  assert.equal(firstPage.diagnostics.truncated, true);
  const secondPage = await provider.getChanges(
    {
      world: WORLD,
      limit: 1,
      cursor: firstPage.nextCursor,
    },
    WORLD_CONTEXT,
  );
  assert.equal(secondPage.changes.length, 1);

  const byTime = await provider.getChanges(
    { world: WORLD, since: 1_002, until: 1_002 },
    WORLD_CONTEXT,
  );
  assert.equal(byTime.changes.length, 1);

  const empty = await provider.getChanges(
    { world: WORLD, sinceRevision: "r2" },
    WORLD_CONTEXT,
  );
  assert.equal(empty.changes.length, 0);

  const byteLimited = await provider.getChanges(
    { world: WORLD, maxBytes: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(byteLimited.changes.length, 1);
  assert.equal(byteLimited.diagnostics.truncated, true);
  assert.notEqual(byteLimited.nextCursor, undefined);
});

test("internal change read rejects malformed revision bounds", async () => {
  const { store } = setupQuery();
  await assert.rejects(
    () =>
      readWorldChanges(
        {
          store,
          providerId: "world:memory",
          freshnessPolicy: emptyWorldFreshnessPolicy(),
          clock: () => 1_000,
        },
        {
          scope: { type: "world", worldId: "world-1" },
          worldId: "world-1",
          generation: "gen-1",
        },
        { world: WORLD, sinceRevision: "bad" },
      ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
});

test("historical read does not masquerade as current", async () => {
  const { provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-2",
        observedAt: 1_002,
        recordedAt: 1_002,
        value: { type: "number", value: 21 },
      }),
      assertion({
        observationId: "obs-mana-history",
        property: { namespace: "fixture", name: "mana" },
        observedAt: 1_002,
        recordedAt: 1_002,
        value: { type: "number", value: 5 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const historical = await provider.getAtRevision(
    { world: WORLD, revision: "r1" },
    WORLD_CONTEXT,
  );
  assert.equal(historical.revision, "r1");
  assert.equal(historical.items[0]?.state.status, "known");
  if (historical.items[0]?.state.status === "known") {
    assert.deepEqual(historical.items[0].state.value, {
      type: "number",
      value: 20,
      unit: "hp",
    });
    assert.equal(
      historical.items[0].state.freshness.status,
      "historical",
    );
  }

  const current = await provider.getCurrent(
    { world: WORLD },
    WORLD_CONTEXT,
  );
  if (current.items[0]?.state.status === "known") {
    assert.deepEqual(current.items[0].state.value, {
      type: "number",
      value: 21,
    });
  }

  const propertyHistory = await provider.getAtRevision(
    {
      world: WORLD,
      revision: "r1",
      properties: [PROPERTY],
    },
    WORLD_CONTEXT,
  );
  assert.equal(propertyHistory.items.length, 1);
  assert.equal(propertyHistory.items[0]?.property.name, "health");

  const staleHistory = await provider.getAtRevision(
    { world: WORLD, revision: "r1", statuses: ["stale"] },
    WORLD_CONTEXT,
  );
  assert.equal(staleHistory.items.length, 0);

  const limitedHistory = await provider.getAtRevision(
    { world: WORLD, revision: "r2", limit: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(limitedHistory.items.length, 1);
  assert.notEqual(limitedHistory.nextCursor, undefined);
  const nextHistory = await provider.getAtRevision(
    {
      world: WORLD,
      revision: "r2",
      limit: 1,
      cursor: limitedHistory.nextCursor,
    },
    WORLD_CONTEXT,
  );
  assert.equal(nextHistory.items.length, 1);
  assert.notEqual(
    nextHistory.items[0]?.property.name,
    limitedHistory.items[0]?.property.name,
  );

  const byteHistory = await provider.getAtRevision(
    { world: WORLD, revision: "r2", maxBytes: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(byteHistory.items.length, 1);
  assert.equal(byteHistory.diagnostics.truncated, true);

  const textHistory = await provider.getAtRevision(
    { world: WORLD, revision: "r2", text: "mana" },
    WORLD_CONTEXT,
  );
  assert.equal(textHistory.items.length, 1);
  assert.equal(textHistory.items[0]?.property.name, "mana");

  await assert.rejects(
    () =>
      provider.getAtRevision(
        { world: WORLD, revision: "r99" },
        WORLD_CONTEXT,
      ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
});

test("unknown query reports stale, retracted and never-observed facts", async () => {
  let now = 1_600;
  const { provider } = setupQuery({
    now: () => now,
    rules: [{ property: PROPERTY, maxAgeMs: 500 }],
  });
  const mana = { namespace: "fixture", name: "mana" } as const;
  const armor = { namespace: "fixture", name: "armor" } as const;
  await provider.ingest(
    batch([
      assertion(),
      assertion({
        observationId: "obs-mana",
        property: mana,
        value: { type: "number", value: 5 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  await provider.ingest(
    batch([
      retraction({
        observationId: "ret-mana",
        targetObservationId: "obs-mana",
        property: mana,
      }),
    ]),
    WORLD_CONTEXT,
  );

  const unknowns = await provider.getUnknowns(
    {
      world: WORLD,
      subjects: [SUBJECT],
      properties: [PROPERTY, mana, armor],
    },
    WORLD_CONTEXT,
  );
  assert.equal(unknowns.items.length, 3);
  const byProperty = new Map(
    unknowns.items.map((item) => [
      item.property?.name,
      item.state.status,
    ]),
  );
  assert.equal(byProperty.get("health"), "stale");
  assert.equal(byProperty.get("mana"), "unknown");
  assert.equal(byProperty.get("armor"), "unknown");
  const armorItem = unknowns.items.find(
    (item) => item.property?.name === "armor",
  );
  assert.equal(
    armorItem?.state.status === "unknown"
      ? armorItem.state.reason
      : undefined,
    "never_observed",
  );

  const tracked = await provider.getUnknowns(
    { world: WORLD, subjects: [SUBJECT] },
    WORLD_CONTEXT,
  );
  assert.equal(tracked.items.length, 2);
});

test("derived and inferred origins stay distinct in current state", async () => {
  const { provider } = setupQuery();
  await provider.ingest(
    batch([
      assertion({
        observationId: "derived",
        property: { namespace: "fixture", name: "derived" },
        origin: "derived",
        source: {
          kind: "system_generated",
          recordedAt: 1_001,
          sourceId: "rule:fixture",
        },
        derivation: {
          ruleId: "fixture-rule",
          ruleVersion: "1",
          inputRefs: [
            {
              providerId: "world:memory",
              resourceType: "world-assertion",
              resourceId: "obs-1",
            },
          ],
        },
        value: { type: "boolean", value: true },
      }),
      assertion({
        observationId: "inferred",
        property: { namespace: "fixture", name: "inferred" },
        origin: "inferred",
        source: {
          kind: "model_inference",
          recordedAt: 1_001,
          sourceId: "model:fixture",
        },
        value: { type: "boolean", value: true },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const current = await provider.getCurrent(
    { world: WORLD },
    WORLD_CONTEXT,
  );
  const origins = new Map(
    current.items.map((item) => [
      item.property.name,
      item.state.status === "known" ? item.state.origin : undefined,
    ]),
  );
  assert.equal(origins.get("derived"), "derived");
  assert.equal(origins.get("inferred"), "inferred");
});

test("generation and scope isolation hold for reads", async () => {
  const { provider } = setupQuery();
  const generationTwo = { ...WORLD, generation: "gen-2" };
  const subjectTwo = { ...SUBJECT, generation: "gen-2" };
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  await provider.ingest(
    {
      world: generationTwo,
      observations: [
        assertion({
          observationId: "gen-2",
          world: generationTwo,
          subject: subjectTwo,
          value: { type: "number", value: 30 },
        }),
      ],
    },
    WORLD_CONTEXT,
  );
  const agentContext: WorldModelCallContext = {
    scope: { type: "agent", agentId: "agent-1" },
  };
  await provider.ingest(
    batch([
      assertion({
        observationId: "agent",
        value: { type: "number", value: 40 },
      }),
    ]),
    agentContext,
  );
  const sessionContext: WorldModelCallContext = {
    scope: { type: "session", sessionId: "session-1" },
  };
  await provider.ingest(
    batch([
      assertion({
        observationId: "session",
        value: { type: "number", value: 50 },
      }),
    ]),
    sessionContext,
  );

  const gen1 = await provider.getCurrent(
    { world: WORLD },
    WORLD_CONTEXT,
  );
  const gen2 = await provider.getCurrent(
    { world: generationTwo },
    WORLD_CONTEXT,
  );
  const agent = await provider.getCurrent(
    { world: WORLD },
    agentContext,
  );
  const session = await provider.getCurrent(
    { world: WORLD },
    sessionContext,
  );
  const valueOf = (result: typeof gen1) =>
    result.items[0]?.state.status === "known"
      ? result.items[0].state.value
      : undefined;
  assert.deepEqual(valueOf(gen1), {
    type: "number",
    value: 20,
    unit: "hp",
  });
  assert.deepEqual(valueOf(gen2), {
    type: "number",
    value: 30,
  });
  assert.deepEqual(valueOf(agent), {
    type: "number",
    value: 40,
  });
  assert.deepEqual(valueOf(session), {
    type: "number",
    value: 50,
  });
});

test("query cancellation is reported as cancelled", async () => {
  const { provider } = setupQuery();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      provider.getCurrent(
        { world: WORLD },
        { ...WORLD_CONTEXT, signal: controller.signal },
      ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "cancelled",
  );
});

test("query scope mismatch and location filters are enforced", async () => {
  const { provider } = setupQuery();
  const location = {
    providerId: "adapter:fixture",
    resourceType: "location",
    resourceId: "loc-1",
  };
  await provider.ingest(
    batch([
      assertion({
        observationId: "located",
        subject: { ...SUBJECT, locationRef: location },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const byLocation = await provider.getCurrent(
    { world: WORLD, locationRefs: [location] },
    WORLD_CONTEXT,
  );
  assert.equal(byLocation.items.length, 1);
  const otherLocation = await provider.getCurrent(
    {
      world: WORLD,
      locationRefs: [{ ...location, resourceId: "loc-other" }],
    },
    WORLD_CONTEXT,
  );
  assert.equal(otherLocation.items.length, 0);
  const otherOrigin = await provider.getCurrent(
    { world: WORLD, origins: ["inferred"] },
    WORLD_CONTEXT,
  );
  assert.equal(otherOrigin.items.length, 0);

  await assert.rejects(
    () =>
      provider.getCurrent(
        { world: WORLD },
        { scope: { type: "world", worldId: "world-2" } },
      ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "permission_denied",
  );
});

test("conflict status and origin filters see retained assertions", async () => {
  const { provider } = setupQuery();
  const conflictProperty = { namespace: "fixture", name: "conflict" };
  await provider.ingest(
    batch([
      assertion({
        observationId: "conflict-a",
        property: conflictProperty,
        origin: "reported",
        source: {
          kind: "adapter_report",
          recordedAt: 1_001,
          sourceId: "adapter:a",
        },
        value: { type: "number", value: 12 },
      }),
      assertion({
        observationId: "conflict-b",
        property: conflictProperty,
        origin: "reported",
        observedAt: 1_002,
        recordedAt: 1_002,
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

  const conflicts = await provider.getCurrent(
    { world: WORLD, statuses: ["conflict"] },
    WORLD_CONTEXT,
  );
  assert.equal(conflicts.items.length, 1);
  const reported = await provider.getCurrent(
    { world: WORLD, origins: ["reported"] },
    WORLD_CONTEXT,
  );
  assert.equal(
    reported.items.some(
      (item) => item.state.status === "conflict",
    ),
    true,
  );
});

test("history at the initial revision is empty, not the current state", async () => {
  const { provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const initial = await provider.getAtRevision(
    { world: WORLD, revision: "r0" },
    WORLD_CONTEXT,
  );
  assert.equal(initial.items.length, 0);
  assert.equal(initial.revision, "r0");
});

test("unknown query reports an unobserved subject and paginates", async () => {
  const { provider } = setupQuery();
  const ghost = {
    kind: "entity",
    worldId: "world-1",
    generation: "gen-1",
    entityId: "ghost",
  } as const;
  const ghostUnknown = await provider.getUnknowns(
    { world: WORLD, subjects: [ghost] },
    WORLD_CONTEXT,
  );
  assert.equal(ghostUnknown.items.length, 1);
  assert.equal(ghostUnknown.items[0]?.property, undefined);
  assert.equal(ghostUnknown.items[0]?.state.status, "unknown");

  const ghostTwo = { ...ghost, entityId: "ghost-2" } as const;
  const twoGhosts = await provider.getUnknowns(
    { world: WORLD, subjects: [ghost, ghostTwo] },
    WORLD_CONTEXT,
  );
  assert.equal(twoGhosts.items.length, 2);

  const unknownProperties = Array.from(
    { length: 3 },
    (_, index) => ({
      namespace: "fixture",
      name: `unknown-${index}`,
    }),
  );
  const first = await provider.getUnknowns(
    {
      world: WORLD,
      subjects: [SUBJECT],
      properties: unknownProperties,
      limit: 1,
    },
    WORLD_CONTEXT,
  );
  assert.equal(first.items.length, 1);
  assert.notEqual(first.nextCursor, undefined);
  const second = await provider.getUnknowns(
    {
      world: WORLD,
      subjects: [SUBJECT],
      properties: unknownProperties,
      limit: 1,
      cursor: first.nextCursor,
    },
    WORLD_CONTEXT,
  );
  assert.equal(second.items.length, 1);
  assert.notEqual(
    second.items[0]?.property?.name,
    first.items[0]?.property?.name,
  );

  const byteLimited = await provider.getUnknowns(
    {
      world: WORLD,
      subjects: [SUBJECT],
      properties: unknownProperties,
      limit: 10,
      maxBytes: 1,
    },
    WORLD_CONTEXT,
  );
  assert.equal(byteLimited.items.length, 1);
  assert.equal(byteLimited.diagnostics.truncated, true);
  assert.notEqual(byteLimited.nextCursor, undefined);
});

test("mixed-case cursor pages remain consistent", async () => {
  const { provider } = setupQuery();
  const lower = {
    ...SUBJECT,
    entityId: "alpha",
  } as const;
  const upper = {
    ...SUBJECT,
    entityId: "Zed",
  } as const;
  await provider.ingest(
    batch([
      assertion({ observationId: "lower", subject: lower }),
      assertion({ observationId: "upper", subject: upper }),
    ]),
    WORLD_CONTEXT,
  );

  const first = await provider.getCurrent(
    { world: WORLD, limit: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(first.items.length, 1);
  assert.notEqual(first.nextCursor, undefined);
  const second = await provider.getCurrent(
    { world: WORLD, limit: 1, cursor: first.nextCursor },
    WORLD_CONTEXT,
  );
  assert.equal(second.items.length, 1);
  const entityIds = [
    first.items[0]?.subject.kind === "entity"
      ? first.items[0].subject.entityId
      : undefined,
    second.items[0]?.subject.kind === "entity"
      ? second.items[0].subject.entityId
      : undefined,
  ];
  assert.deepEqual(entityIds.sort(), ["Zed", "alpha"]);

  const ghostLower = {
    ...SUBJECT,
    entityId: "alpha-ghost",
  } as const;
  const ghostUpper = {
    ...SUBJECT,
    entityId: "Zed-ghost",
  } as const;
  const unknownFirst = await provider.getUnknowns(
    { world: WORLD, subjects: [ghostLower, ghostUpper], limit: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(unknownFirst.items.length, 1);
  assert.notEqual(unknownFirst.nextCursor, undefined);
  const unknownSecond = await provider.getUnknowns(
    {
      world: WORLD,
      subjects: [ghostLower, ghostUpper],
      limit: 1,
      cursor: unknownFirst.nextCursor,
    },
    WORLD_CONTEXT,
  );
  assert.equal(unknownSecond.items.length, 1);
});

test("unknown query reads requested pairs beyond the projection page cap", async () => {
  const { provider } = setupQuery();
  const observations = Array.from({ length: 129 }, (_, index) =>
    assertion({
      observationId: `p-${index}`,
      property: {
        namespace: "fixture",
        name: `p-${String(index).padStart(3, "0")}`,
      },
      value: { type: "number", value: index },
    }),
  );
  await provider.ingest(batch(observations), WORLD_CONTEXT);

  const missing = await provider.getUnknowns(
    {
      world: WORLD,
      subjects: [SUBJECT],
      properties: [{ namespace: "fixture", name: "missing" }],
    },
    WORLD_CONTEXT,
  );
  assert.equal(missing.items.length, 1);
  assert.equal(missing.items[0]?.state.status, "unknown");
  assert.equal(missing.diagnostics.truncated, false);

  const known = await provider.getUnknowns(
    {
      world: WORLD,
      subjects: [SUBJECT],
      properties: [{ namespace: "fixture", name: "p-128" }],
    },
    WORLD_CONTEXT,
  );
  assert.equal(known.items.length, 0);
});

test("history and current agree on a single oversized item", async () => {
  const { provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const current = await provider.getCurrent(
    { world: WORLD, maxBytes: 1 },
    WORLD_CONTEXT,
  );
  const history = await provider.getAtRevision(
    { world: WORLD, revision: "r1", maxBytes: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(current.items.length, 1);
  assert.equal(history.items.length, 1);
  assert.equal(current.diagnostics.truncated, false);
  assert.equal(history.diagnostics.truncated, false);
});

test("unknown query filters properties without subjects", async () => {
  const { provider } = setupQuery();
  const mana = { namespace: "fixture", name: "mana" } as const;
  await provider.ingest(
    batch([
      assertion(),
      assertion({
        observationId: "mana",
        property: mana,
        value: { type: "number", value: 5 },
      }),
    ]),
    WORLD_CONTEXT,
  );
  await provider.ingest(
    batch([
      retraction({
        observationId: "ret-mana",
        targetObservationId: "mana",
        property: mana,
      }),
    ]),
    WORLD_CONTEXT,
  );

  const healthOnly = await provider.getUnknowns(
    { world: WORLD, properties: [PROPERTY] },
    WORLD_CONTEXT,
  );
  assert.equal(healthOnly.items.length, 0);

  const manaOnly = await provider.getUnknowns(
    { world: WORLD, properties: [mana] },
    WORLD_CONTEXT,
  );
  assert.equal(manaOnly.items.length, 1);
  assert.equal(manaOnly.items[0]?.property?.name, "mana");
});

test("entity read with an unmatched property filter is empty, not null", async () => {
  const { provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  const result = await provider.getEntity(
    {
      world: WORLD,
      entity: SUBJECT,
      properties: [{ namespace: "fixture", name: "missing" }],
    },
    WORLD_CONTEXT,
  );
  assert.notEqual(result, null);
  assert.equal(result?.items.length, 0);
});

test("status filtering scans multiple bounded pages", async () => {
  const now = 1_600;
  const { provider } = setupQuery({
    now: () => now,
    rules: [
      {
        property: { namespace: "fixture", name: "zzz" },
        maxAgeMs: 0,
      },
    ],
  });
  await provider.ingest(
    batch([
      assertion({
        observationId: "aaa-0",
        property: { namespace: "fixture", name: "aaa-0" },
        value: { type: "number", value: 1 },
      }),
      assertion({
        observationId: "aaa-1",
        property: { namespace: "fixture", name: "aaa-1" },
        value: { type: "number", value: 2 },
      }),
      assertion({
        observationId: "zzz",
        property: { namespace: "fixture", name: "zzz" },
        value: { type: "number", value: 3 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const stale = await provider.getCurrent(
    { world: WORLD, statuses: ["stale"], limit: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(stale.items.length, 1);
  assert.equal(stale.items[0]?.property.name, "zzz");
  assert.equal(stale.diagnostics.truncated, false);
});

test("provider close makes health unavailable", async () => {
  const { provider } = setupQuery();
  await provider.close?.();
  assert.equal((await provider.health()).status, "unavailable");
  assert.equal(provider.identity.domain, "world");
});

test("unavailable projections are excluded by freshness filters", async () => {
  const { store, provider } = setupQuery();
  await store.transaction((tx) => {
    tx.putProjection({
      scope: { type: "world", worldId: "world-1" },
      worldId: "world-1",
      generation: "gen-1",
      subject: SUBJECT,
      property: { namespace: "fixture", name: "offline" },
      state: {
        status: "unavailable",
        reason: "source offline",
        lastKnown: { type: "number", value: 1 },
      },
    });
  });

  const freshness = await provider.getCurrent(
    { world: WORLD, freshness: ["unknown"] },
    WORLD_CONTEXT,
  );
  assert.equal(freshness.items.length, 0);
  const status = await provider.getCurrent(
    { world: WORLD, statuses: ["unavailable"] },
    WORLD_CONTEXT,
  );
  assert.equal(status.items.length, 1);
});

test("history origin filters exclude unknown states", async () => {
  const { provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  await provider.ingest(batch([retraction()]), WORLD_CONTEXT);
  const result = await provider.getAtRevision(
    { world: WORLD, revision: "r2", origins: ["observed"] },
    WORLD_CONTEXT,
  );
  assert.equal(result.items.length, 0);
});

test("scan cap reports partial instead of scanning without bound", async () => {
  const now = 1_600;
  const { provider } = setupQuery({
    now: () => now,
    rules: [
      {
        property: { namespace: "fixture", name: "zzz" },
        maxAgeMs: 0,
      },
    ],
  });
  const observations = Array.from({ length: 9 }, (_, index) =>
    assertion({
      observationId: `aaa-${index}`,
      property: {
        namespace: "fixture",
        name: `aaa-${index}`,
      },
      value: { type: "number", value: index },
    }),
  );
  observations.push(
    assertion({
      observationId: "zzz",
      property: { namespace: "fixture", name: "zzz" },
      value: { type: "number", value: 99 },
    }),
  );
  await provider.ingest(batch(observations), WORLD_CONTEXT);

  const result = await provider.getCurrent(
    { world: WORLD, statuses: ["stale"], limit: 1 },
    WORLD_CONTEXT,
  );
  assert.equal(result.items.length, 0);
  assert.equal(result.diagnostics.truncated, true);
});

test("history read reports truncation for an oversized current projection", async () => {
  const { provider } = setupQuery();
  const observations = Array.from({ length: 129 }, (_, index) =>
    assertion({
      observationId: `p-${index}`,
      property: {
        namespace: "fixture",
        name: `p-${String(index).padStart(3, "0")}`,
      },
      value: { type: "number", value: index },
    }),
  );
  await provider.ingest(batch(observations), WORLD_CONTEXT);
  const result = await provider.getAtRevision(
    { world: WORLD, revision: "r0" },
    WORLD_CONTEXT,
  );
  assert.equal(result.items.length, 0);
  assert.equal(result.diagnostics.truncated, true);
  assert.equal(
    result.diagnostics.issues.some(
      (issue) => issue.code === "history_truncated",
    ),
    true,
  );
});

test("history window truncation is reported, not guessed", async () => {
  const { provider } = setupQuery();
  const total = 1_001;
  for (let offset = 0; offset < total; offset += 256) {
    const size = Math.min(256, total - offset);
    const observations = Array.from({ length: size }, (_, index) => {
      const number = offset + index;
      return assertion({
        observationId: `h-${number}`,
        property: {
          namespace: "fixture",
          name: `h-${String(number).padStart(4, "0")}`,
        },
        value: { type: "number", value: number },
      });
    });
    await provider.ingest(batch(observations), WORLD_CONTEXT);
  }

  const result = await provider.getAtRevision(
    { world: WORLD, revision: "r0" },
    WORLD_CONTEXT,
  );
  assert.equal(result.items.length, 0);
  assert.equal(result.diagnostics.truncated, true);
  assert.equal(
    result.diagnostics.issues.some(
      (issue) => issue.code === "history_truncated",
    ),
    true,
  );
});

test("history ignores subject-level changes without a property", async () => {
  const { store, provider } = setupQuery();
  await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  await store.transaction((tx) => {
    tx.appendChange({
      eventId: "subject-level",
      worldId: "world-1",
      generation: "gen-1",
      scope: { type: "world", worldId: "world-1" },
      revision: "r1",
      kind: "entity_discovered",
      subject: SUBJECT,
      evidenceRefs: [],
      recordedAt: 1_000,
    });
  });
  const result = await provider.getAtRevision(
    { world: WORLD, revision: "r0" },
    WORLD_CONTEXT,
  );
  assert.equal(result.items.length, 0);
});

test("current query scopes to one entity and property", async () => {
  const { provider } = setupQuery();
  const subjectTwo = {
    ...SUBJECT,
    entityId: "player-2",
  } as const;
  await provider.ingest(
    batch([
      assertion(),
      assertion({
        observationId: "other",
        subject: subjectTwo,
        value: { type: "number", value: 30 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const scoped = await provider.getCurrent(
    { world: WORLD, subjects: [SUBJECT] },
    WORLD_CONTEXT,
  );
  assert.equal(scoped.items.length, 1);
  assert.equal(scoped.items[0]?.subject.kind, "entity");

  const missingProperty = await provider.getCurrent(
    {
      world: WORLD,
      subjects: [SUBJECT],
      properties: [{ namespace: "fixture", name: "missing" }],
    },
    WORLD_CONTEXT,
  );
  assert.equal(missingProperty.items.length, 0);

  const otherEntity = await provider.getCurrent(
    {
      world: WORLD,
      subjects: [subjectTwo],
      properties: [PROPERTY],
    },
    WORLD_CONTEXT,
  );
  assert.equal(otherEntity.items.length, 1);
  assert.equal(
    otherEntity.items[0]?.subject.kind === "entity"
      ? otherEntity.items[0].subject.entityId
      : undefined,
    "player-2",
  );
});

test("natural-language world queries match literal property terms", async () => {
  const { provider } = setupQuery();
  await provider.ingest(
    batch([
      assertion({
        observationId: "position",
        property: { namespace: "minecraft", name: "self.position" },
        value: { type: "string", value: "0 64 0" },
      }),
      assertion({
        observationId: "inventory",
        property: { namespace: "minecraft", name: "inventory.empty_slots" },
        value: { type: "number", value: 3 },
      }),
    ]),
    WORLD_CONTEXT,
  );

  const natural = await provider.getCurrent(
    {
      world: WORLD,
      text: "current player state position inventory goals",
    },
    WORLD_CONTEXT,
  );
  assert.deepEqual(
    natural.items.map((item) => item.property.name).sort(),
    ["inventory.empty_slots", "self.position"],
  );

  const short = await provider.getCurrent(
    { world: WORLD, text: "a" },
    WORLD_CONTEXT,
  );
  assert.equal(short.items.length, 0);

  const punctuated = await provider.getCurrent(
    { world: WORLD, text: "self.position." },
    WORLD_CONTEXT,
  );
  assert.equal(punctuated.items.length, 1);
});

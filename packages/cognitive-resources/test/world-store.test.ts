import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludens/cognitive-resources/contracts";
import type {
  WorldModelProvider,
  WorldStateRevision,
} from "@ludens/cognitive-resources/world";
import type {
  WorldChangeListQuery,
  WorldProjectionListQuery,
} from "@ludens/cognitive-resources/world/ports";
import {
  ADDRESS,
  assertion,
  batch,
  PARTITION,
  PROPERTY as HEALTH,
  retraction,
  setup,
  SUBJECT,
  WORLD_CONTEXT,
} from "./world-test-helpers.ts";

const SUBJECT_B = {
  ...SUBJECT,
  entityId: "player-2",
} as const;

const MANA = { namespace: "fixture", name: "mana" } as const;
const ARMOR = { namespace: "fixture", name: "armor" } as const;

async function seed(provider: WorldModelProvider): Promise<void> {
  await provider.ingest(
    batch([
      assertion({
        observationId: "a",
        value: { type: "number", value: 20 },
      }),
      assertion({
        observationId: "b",
        subject: SUBJECT_B,
        origin: "reported",
        source: {
          kind: "adapter_report",
          recordedAt: 1_001,
          sourceId: "adapter:b",
        },
        value: { type: "number", value: 5 },
      }),
      assertion({
        observationId: "c1",
        property: MANA,
        value: { type: "number", value: 7 },
      }),
      assertion({
        observationId: "c2",
        property: MANA,
        origin: "reported",
        observedAt: 1_002,
        recordedAt: 1_002,
        source: {
          kind: "adapter_report",
          recordedAt: 1_002,
          sourceId: "adapter:b",
        },
        value: { type: "number", value: 8 },
      }),
      assertion({
        observationId: "d",
        property: ARMOR,
        value: { type: "number", value: 9 },
      }),
      retraction({
        observationId: "d-retract",
        targetObservationId: "d",
        property: ARMOR,
      }),
    ]),
    WORLD_CONTEXT,
  );
}

test("store reads idempotency, source sequence, revisions and cursors", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch(
      [
        assertion({
          observationId: "obs-1",
          idempotencyKey: "idem-1",
          sourceSequence: 10,
        }),
      ],
      { cursor: "cursor-1" },
    ),
    WORLD_CONTEXT,
  );

  const result = await store.transaction((tx) => ({
    byKey: tx.findObservationByIdempotencyKey(
      PARTITION,
      "idem-1",
    ),
    latest: tx.latestSourceAssertion(ADDRESS, "adapter:fixture"),
    missingLatest: tx.latestSourceAssertion(
      ADDRESS,
      "adapter:missing",
    ),
    revision: tx.getCurrentRevision(PARTITION),
    record: tx.getRevisionRecord(PARTITION, "r1"),
    cursor: tx.getSourceCursor(PARTITION, "adapter:fixture"),
  }));
  assert.equal(result.byKey?.observation.observationId, "obs-1");
  assert.equal(
    result.latest?.observation.observationId,
    "obs-1",
  );
  assert.equal(result.missingLatest, null);
  assert.equal(result.revision.revision, "r1");
  assert.equal(result.record?.revision, "r1");
  assert.equal(result.cursor, "cursor-1");
});

test("projection queries filter, paginate and describe tracked facts", async () => {
  const { store, provider } = setup();
  await seed(provider);

  const cases: readonly {
    readonly label: string;
    readonly query: Partial<WorldProjectionListQuery>;
    readonly expected: number;
  }[] = [
    { label: "all", query: {}, expected: 4 },
    {
      label: "subject",
      query: { subjects: [SUBJECT] },
      expected: 3,
    },
    {
      label: "property",
      query: { properties: [HEALTH] },
      expected: 2,
    },
    { label: "text", query: { text: "player-2" }, expected: 1 },
    {
      label: "origin",
      query: { origins: ["reported"] },
      expected: 2,
    },
    {
      label: "status",
      query: { statuses: ["conflict"] },
      expected: 1,
    },
  ];
  for (const item of cases) {
    const page = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        limit: 10,
        ...item.query,
      }),
    );
    assert.equal(page.records.length, item.expected, item.label);
  }

  const firstPage = await store.transaction((tx) =>
    tx.listProjections({ partition: PARTITION, limit: 2 }),
  );
  assert.equal(firstPage.records.length, 2, "first page");
  assert.notEqual(
    firstPage.nextCursor,
    undefined,
    "first page cursor",
  );
  const secondPage = await store.transaction((tx) =>
    tx.listProjections({
      partition: PARTITION,
      limit: 2,
      after: firstPage.nextCursor,
    }),
  );
  assert.equal(secondPage.records.length, 2, "second page");
  assert.equal(
    secondPage.nextCursor,
    undefined,
    "second page cursor",
  );

  const subjects = await store.transaction((tx) =>
    tx.listTrackedSubjects(PARTITION, undefined, 1),
  );
  assert.equal(subjects.subjects.length, 1, "first subject page");
  assert.notEqual(
    subjects.nextCursor,
    undefined,
    "subject cursor",
  );
  const nextSubjects = await store.transaction((tx) =>
    tx.listTrackedSubjects(PARTITION, subjects.nextCursor, 1),
  );
  assert.equal(
    nextSubjects.subjects.length,
    1,
    "second subject page",
  );

  const properties = await store.transaction((tx) =>
    tx.listTrackedProperties(PARTITION, SUBJECT),
  );
  assert.equal(properties.length, 3, "tracked properties");
});

test("change queries filter and paginate", async () => {
  const { store, provider } = setup();
  await seed(provider);

  const cases: readonly {
    readonly label: string;
    readonly query: Partial<WorldChangeListQuery>;
    readonly expected: number;
  }[] = [
    { label: "all", query: {}, expected: 3 },
    {
      label: "kind",
      query: { kinds: ["conflict_introduced"] },
      expected: 1,
    },
    {
      label: "subject",
      query: { subjects: [SUBJECT_B] },
      expected: 1,
    },
    {
      label: "time",
      query: { since: 1_002, until: 1_002 },
      expected: 1,
    },
    {
      label: "after revision",
      query: { afterRevisionNumber: 1 },
      expected: 0,
    },
    {
      label: "before revision",
      query: { untilRevisionNumber: 0 },
      expected: 0,
    },
    {
      label: "before time",
      query: { until: 1_000 },
      expected: 0,
    },
    {
      label: "other partition",
      query: { partition: { ...PARTITION, worldId: "world-2" } },
      expected: 0,
    },
  ];
  for (const item of cases) {
    const page = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        limit: 10,
        ...item.query,
      }),
    );
    assert.equal(page.changes.length, item.expected, item.label);
  }

  const page = await store.transaction((tx) =>
    tx.listChanges({ partition: PARTITION, limit: 1 }),
  );
  assert.equal(page.changes.length, 1, "first page");
  assert.notEqual(page.nextCursor, undefined, "first page cursor");
  const nextPage = await store.transaction((tx) =>
    tx.listChanges({
      partition: PARTITION,
      limit: 1,
      after: page.nextCursor,
    }),
  );
  assert.equal(nextPage.changes.length, 1, "second page");

  const unknownCursor = await store.transaction((tx) =>
    tx.listChanges({
      partition: PARTITION,
      limit: 10,
      after: "missing",
    }),
  );
  assert.equal(unknownCursor.changes.length, 0, "unknown cursor");

});

test("stale projections retain origin and status", async () => {
  const { store } = setup();
  await store.transaction((tx) => {
    tx.putProjection({
      scope: { type: "world", worldId: "world-1" },
      worldId: "world-1",
      generation: "gen-1",
      subject: SUBJECT,
      property: { namespace: "fixture", name: "stale" },
      state: {
        status: "stale",
        lastKnown: { type: "number", value: 1 },
        origin: "observed",
      },
    });
  });

  const stale = await store.transaction((tx) =>
    tx.listProjections({
      partition: PARTITION,
      statuses: ["stale"],
      limit: 10,
    }),
  );
  assert.equal(stale.records.length, 1);
  const observed = await store.transaction((tx) =>
    tx.listProjections({
      partition: PARTITION,
      origins: ["observed"],
      limit: 10,
    }),
  );
  assert.equal(
    observed.records.some(
      (record) => record.property.name === "stale",
    ),
    true,
  );
});

test("store rejects duplicate writes and invalid revisions", async () => {
  const { store, provider } = setup();
  await provider.ingest(
    batch([
      assertion({
        observationId: "obs-1",
        idempotencyKey: "idem-1",
      }),
    ]),
    WORLD_CONTEXT,
  );

  await assert.rejects(
    () =>
      store.transaction((tx) => {
        const existing = tx.findObservation("obs-1");
        if (existing === null) {
          throw new Error("expected observation");
        }
        tx.appendObservation(existing);
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "storage_error",
  );

  await assert.rejects(
    () =>
      store.transaction((tx) => {
        const existing = tx.findObservation("obs-1");
        if (existing === null) {
          throw new Error("expected observation");
        }
        tx.appendObservation({
          ...existing,
          observation: {
            ...existing.observation,
            observationId: "obs-2",
          },
        });
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "storage_error",
  );

  await assert.rejects(
    () =>
      store.transaction((tx) =>
        tx.setObservationActive("missing", false),
      ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "storage_error",
  );

  const badRevision: WorldStateRevision = {
    worldId: "world-1",
    generation: "gen-1",
    scope: { type: "world", worldId: "world-1" },
    revision: "bad",
    recordedAt: 1_000,
    changedRefs: [],
  };
  await assert.rejects(
    () => store.transaction((tx) => tx.appendRevision(badRevision)),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "storage_error",
  );

  const backwards: WorldStateRevision = {
    ...badRevision,
    revision: "r0",
  };
  await assert.rejects(
    () => store.transaction((tx) => tx.appendRevision(backwards)),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "storage_error",
  );
});

test("close waits for accepted work and rejects new transactions", async () => {
  const { store } = setup();
  assert.equal((await store.health()).status, "healthy");

  const accepted = store.transaction((tx) => {
    tx.setSourceCursor(
      PARTITION,
      "adapter:fixture",
      "cursor-1",
    );
    return "ok";
  });
  const closing = store.close?.();
  assert.deepEqual(await Promise.all([accepted, closing]), [
    "ok",
    undefined,
  ]);
  assert.equal((await store.health()).status, "unavailable");
  await store.close?.();

  await assert.rejects(
    () =>
      store.transaction(() => {
        throw new Error("unreachable");
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "provider_unavailable",
  );
});

test("cancellation before commit rolls back uncommitted writes", async () => {
  const { store } = setup();
  const controller = new AbortController();
  await assert.rejects(() =>
    store.transaction(
      (tx) => {
        tx.setSourceCursor(
          PARTITION,
          "adapter:fixture",
          "cursor-1",
        );
        controller.abort();
      },
      { signal: controller.signal },
    ),
  );
  const cursor = await store.transaction((tx) =>
    tx.getSourceCursor(PARTITION, "adapter:fixture"),
  );
  assert.equal(cursor, undefined);
});

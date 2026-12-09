import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  WorldAssertionObservation,
  WorldKnowledgeState,
  WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world";
import type {
  WorldProjectionRecord,
  WorldStoredObservation,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  compareWorldObservationOrder,
  latestAssertionPerSource,
  projectWorldState,
  projectionChangeKind,
  worldProjectionQueryTerms,
  worldProjectionTextMatches,
  worldStateSignature,
} from "@ludensagent/cognitive-resources/world/projection";
import {
  ADDRESS,
  assertion as observation,
  PROPERTY,
  SUBJECT,
} from "./world-test-helpers.ts";

function stored(
  item: WorldAssertionObservation,
  active = true,
): WorldStoredObservation {
  return {
    observation: item,
    scope: { type: "world", worldId: "world-1" },
    semanticHash: "hash",
    active,
    late: false,
    acceptedRevision: "r1",
    observationRef: {
      providerId: "world:memory",
      resourceType: "world-assertion",
      resourceId: item.observationId,
    },
  };
}

function previous(
  state: WorldKnowledgeState<WorldPropertyValue>,
): WorldProjectionRecord {
  return {
    scope: { type: "world", worldId: "world-1" },
    worldId: "world-1",
    generation: "gen-1",
    subject: SUBJECT,
    property: PROPERTY,
    state,
  };
}

test("latest assertion per source is ordered and ignores inactive records", () => {
  const records = [
    stored(
      observation({
        observationId: "a1",
        sourceSequence: 1,
        value: { type: "number", value: 1 },
      }),
    ),
    stored(
      observation({
        observationId: "a2",
        sourceSequence: 2,
        value: { type: "number", value: 2 },
      }),
    ),
    stored(
      observation({
        observationId: "b1",
        source: {
          kind: "adapter_report",
          recordedAt: 1_000,
          sourceId: "adapter:b",
        },
        origin: "reported",
        value: { type: "number", value: 3 },
      }),
    ),
    stored(
      observation({
        observationId: "inactive",
        sourceSequence: 9,
        value: { type: "number", value: 9 },
      }),
      false,
    ),
  ];

  const latest = latestAssertionPerSource(records);
  assert.equal(latest.length, 2);
  assert.deepEqual(
    latest.map((record) => record.observation.observationId),
    ["a2", "b1"],
  );
});

test("observation ordering uses sequence, time and a stable tie break", () => {
  const base = observation({ observationId: "obs-a" });
  const sequenceHigher = observation({
    observationId: "obs-b",
    sourceSequence: 2,
  });
  const sequenceLower = observation({
    observationId: "obs-c",
    sourceSequence: 1,
  });
  assert.equal(
    compareWorldObservationOrder(sequenceLower, sequenceHigher) < 0,
    true,
  );

  const later = observation({
    observationId: "obs-later",
    observedAt: 2_000,
  });
  assert.equal(compareWorldObservationOrder(base, later) < 0, true);

  const sameTimeLowerId = observation({
    observationId: "obs-a",
    observedAt: 1_000,
  });
  const sameTimeHigherId = observation({
    observationId: "obs-b",
    observedAt: 1_000,
  });
  assert.equal(
    compareWorldObservationOrder(sameTimeHigherId, sameTimeLowerId) > 0,
    true,
  );

  const noTimeLater = observation({
    observationId: "obs-c",
    observedAt: undefined,
    assertedAt: undefined,
    recordedAt: 2_000,
  });
  const noTimeEarlier = observation({
    observationId: "obs-d",
    observedAt: undefined,
    assertedAt: undefined,
    recordedAt: 1_000,
  });
  assert.equal(
    compareWorldObservationOrder(noTimeLater, noTimeEarlier) > 0,
    true,
  );

  const earlierAssertedLaterReceived = observation({
    observationId: "obs-x",
    observedAt: undefined,
    assertedAt: 500,
    recordedAt: 1_002,
  });
  const observedEarlierReceived = observation({
    observationId: "obs-y",
    observedAt: 1_000,
    assertedAt: undefined,
    recordedAt: 1_001,
  });
  assert.equal(
    compareWorldObservationOrder(
      earlierAssertedLaterReceived,
      observedEarlierReceived,
    ) > 0,
    true,
  );

  const assertedEarlier = observation({
    observationId: "obs-asserted-early",
    observedAt: undefined,
    assertedAt: 1_000,
  });
  const assertedLater = observation({
    observationId: "obs-asserted-late",
    observedAt: undefined,
    assertedAt: 2_000,
  });
  assert.equal(
    compareWorldObservationOrder(assertedLater, assertedEarlier) > 0,
    true,
  );
});

test("unknown projection keeps the previous last-known value", () => {
  const cases: readonly {
    readonly label: string;
    readonly state: WorldKnowledgeState<WorldPropertyValue> | null;
    readonly expected: WorldPropertyValue | undefined;
  }[] = [
    {
      label: "stale",
      state: {
        status: "stale",
        lastKnown: { type: "number", value: 5 },
        reason: "old",
      },
      expected: { type: "number", value: 5 },
    },
    {
      label: "unavailable",
      state: {
        status: "unavailable",
        reason: "offline",
        lastKnown: { type: "number", value: 6 },
      },
      expected: { type: "number", value: 6 },
    },
    {
      label: "unknown",
      state: {
        status: "unknown",
        lastKnown: { type: "number", value: 7 },
      },
      expected: { type: "number", value: 7 },
    },
    {
      label: "conflict",
      state: { status: "conflict", assertions: [] },
      expected: undefined,
    },
    { label: "none", state: null, expected: undefined },
  ];

  for (const item of cases) {
    const result = projectWorldState({
      address: ADDRESS,
      assertions: [],
      previous: item.state === null ? null : previous(item.state),
    });
    assert.equal(result.state.status, "unknown", item.label);
    if (result.state.status === "unknown") {
      assert.deepEqual(
        result.state.lastKnown,
        item.expected,
        item.label,
      );
      assert.equal(
        result.state.reason,
        item.state === null
          ? "never_observed"
          : "all_assertions_inactive",
        item.label,
      );
    }
  }
});

test("agreeing sources produce known state and bounded evidence", () => {
  const records = Array.from({ length: 20 }, (_, index) =>
    stored(
      observation({
        observationId: `obs-${index}`,
        origin: "reported",
        source: {
          kind: "adapter_report",
          recordedAt: 1_000,
          sourceId: `adapter:${index}`,
        },
        evidenceRefs: [
          {
            id: `evidence-${index}`,
            source: {
              providerId: "adapter:fixture",
              resourceType: "evidence",
              resourceId: `evidence-${index}`,
            },
            relation: "supports",
          },
        ],
        value: { type: "number", value: 1 },
      }),
    ),
  );

  const result = projectWorldState({
    address: ADDRESS,
    assertions: records,
    previous: null,
  });
  assert.equal(result.state.status, "known");
  if (result.state.status === "known") {
    assert.equal(result.state.evidenceRefs.length, 16);
    assert.equal(result.state.assertions.length, 20);
  }
});

test("disagreeing sources produce conflict with retained assertions", () => {
  const records = [
    stored(
      observation({
        observationId: "obs-a",
        source: {
          kind: "adapter_report",
          recordedAt: 1_000,
          sourceId: "adapter:a",
        },
        origin: "reported",
        value: { type: "number", value: 12 },
      }),
    ),
    stored(
      observation({
        observationId: "obs-b",
        source: {
          kind: "adapter_report",
          recordedAt: 1_000,
          sourceId: "adapter:b",
        },
        origin: "reported",
        value: { type: "number", value: 10 },
      }),
    ),
  ];
  const result = projectWorldState({
    address: ADDRESS,
    assertions: records,
    previous: null,
  });
  assert.equal(result.state.status, "conflict");
  if (result.state.status === "conflict") {
    assert.equal(result.state.assertions.length, 2);
  }
});

test("state signatures ignore freshness but distinguish conflict", () => {
  const knownCurrent: WorldKnowledgeState<WorldPropertyValue> = {
    status: "known",
    value: { type: "number", value: 1 },
    origin: "observed",
    freshness: { status: "current" },
    confidence: { kind: "unknown" },
    evidenceRefs: [],
    assertions: [],
  };
  const knownUnknown = {
    ...knownCurrent,
    freshness: { status: "unknown" as const },
  };
  assert.equal(
    worldStateSignature(knownCurrent),
    worldStateSignature(knownUnknown),
  );
  assert.notEqual(
    worldStateSignature(knownCurrent),
    worldStateSignature({
      status: "conflict",
      assertions: [],
    }),
  );
});

test("change kinds describe discovery, conflict and correction", () => {
  const known = previous({
    status: "known",
    value: { type: "number", value: 1 },
    origin: "observed",
    freshness: { status: "unknown" },
    confidence: { kind: "unknown" },
    evidenceRefs: [],
    assertions: [],
  });
  const conflict = previous({
    status: "conflict",
    assertions: [],
  });
  assert.equal(
    projectionChangeKind(null, known, "assertion"),
    "entity_discovered",
  );
  assert.equal(
    projectionChangeKind(known, conflict, "assertion"),
    "conflict_introduced",
  );
  assert.equal(
    projectionChangeKind(conflict, known, "assertion"),
    "conflict_resolved",
  );
  assert.equal(
    projectionChangeKind(known, known, "retraction"),
    "assertion_retracted",
  );
  assert.equal(
    projectionChangeKind(known, known, "supersede"),
    "assertion_superseded",
  );
  assert.equal(
    projectionChangeKind(known, known, "assertion"),
    "property_changed",
  );
});

test("world lexical queries tokenize and keep dotted literals", () => {
  const record = previous({
    status: "known",
    value: { type: "number", value: 1 },
    origin: "observed",
    freshness: { status: "unknown" },
    confidence: { kind: "unknown" },
    evidenceRefs: [],
    assertions: [],
  });
  assert.deepEqual(worldProjectionQueryTerms("current player-1 status"), [
    "current",
    "player-1",
    "status",
  ]);
  assert.deepEqual(worldProjectionQueryTerms("self.position"), [
    "self.position",
  ]);
  assert.deepEqual(worldProjectionQueryTerms("health."), ["health"]);
  assert.deepEqual(worldProjectionQueryTerms("health health mana"), [
    "health",
    "mana",
  ]);
  assert.equal(
    worldProjectionQueryTerms(
      "one two three four five six seven eight nine ten",
    ).length,
    8,
  );
  assert.deepEqual(worldProjectionQueryTerms("  a  "), []);
  assert.equal(worldProjectionTextMatches(record, ""), true);
  assert.equal(worldProjectionTextMatches(record, "current player-1"), true);
  assert.equal(worldProjectionTextMatches(record, "goals dreams"), false);
  assert.equal(worldProjectionTextMatches(record, "a"), false);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  emptyWorldFreshnessPolicy,
  evaluateWorldFreshness,
  parseWorldFreshnessPolicy,
  type WorldFactAssertionRef,
  type WorldKnowledgeState,
  type WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world";

const PROPERTY = { namespace: "fixture", name: "health" } as const;

const ASSERTION: WorldFactAssertionRef = {
  observationId: "obs-1",
  sourceKind: "direct_observation",
  sourceId: "adapter:fixture",
  origin: "observed",
  observedAt: 1_000,
  recordedAt: 1_000,
  evidenceRefs: [],
  value: { type: "number", value: 20 },
};

function known(
  assertions: readonly WorldFactAssertionRef[] = [ASSERTION],
): WorldKnowledgeState<WorldPropertyValue> {
  return {
    status: "known",
    value: { type: "number", value: 20 },
    origin: "observed",
    freshness: { status: "current" },
    confidence: { kind: "unknown" },
    evidenceRefs: [],
    assertions,
  };
}

test("freshness defaults to current without a matching rule", () => {
  const policy = emptyWorldFreshnessPolicy();
  assert.deepEqual(policy.rules, []);
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, policy, 100_000),
    { status: "current", verifiedAt: 1_000 },
  );

  const otherRule = {
    rules: [
      {
        property: { namespace: "fixture", name: "mana" },
        maxAgeMs: 10,
      },
    ],
  };
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, otherRule, 100_000),
    { status: "current", verifiedAt: 1_000 },
  );
});

test("property rules mark stale after the max age", () => {
  const policy = {
    rules: [{ property: PROPERTY, maxAgeMs: 500 }],
  };
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, policy, 1_500),
    { status: "current", verifiedAt: 1_000 },
  );
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, policy, 1_501),
    { status: "stale", lastVerifiedAt: 1_000 },
  );
});

test("origin and source rules select facts independently", () => {
  const byOrigin = {
    rules: [{ origin: "observed" as const, maxAgeMs: 500 }],
  };
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, byOrigin, 1_501),
    { status: "stale", lastVerifiedAt: 1_000 },
  );

  const bySource = {
    rules: [{ sourceId: "adapter:fixture", maxAgeMs: 500 }],
  };
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, bySource, 1_501),
    { status: "stale", lastVerifiedAt: 1_000 },
  );

  const otherOrigin = {
    rules: [{ origin: "reported" as const, maxAgeMs: 1 }],
  };
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, otherOrigin, 100_000),
    { status: "current", verifiedAt: 1_000 },
  );

  const otherSource = {
    rules: [{ sourceId: "adapter:other", maxAgeMs: 1 }],
  };
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, otherSource, 100_000),
    { status: "current", verifiedAt: 1_000 },
  );
});

test("the first matching freshness rule wins", () => {
  const policy = {
    rules: [
      { property: PROPERTY, origin: "observed" as const, maxAgeMs: 100 },
      { property: PROPERTY, maxAgeMs: 10_000 },
    ],
  };
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, policy, 1_050),
    { status: "current", verifiedAt: 1_000 },
  );
  assert.deepEqual(
    evaluateWorldFreshness(known(), PROPERTY, policy, 1_101),
    { status: "stale", lastVerifiedAt: 1_000 },
  );
});

test("non-known states have no freshness or preserve stale", () => {
  const policy = emptyWorldFreshnessPolicy();
  assert.equal(
    evaluateWorldFreshness(
      {
        status: "conflict",
        assertions: [],
      },
      PROPERTY,
      policy,
      1_000,
    ),
    null,
  );
  assert.equal(
    evaluateWorldFreshness(
      { status: "unknown" },
      PROPERTY,
      policy,
      1_000,
    ),
    null,
  );
  assert.equal(
    evaluateWorldFreshness(
      { status: "unavailable", reason: "offline" },
      PROPERTY,
      policy,
      1_000,
    ),
    null,
  );
  assert.deepEqual(
    evaluateWorldFreshness(
      {
        status: "stale",
        lastKnown: { type: "number", value: 20 },
        lastVerifiedAt: 900,
      },
      PROPERTY,
      policy,
      1_000,
    ),
    { status: "stale", lastVerifiedAt: 900 },
  );
});

test("a known state without assertion time has unknown freshness", () => {
  assert.deepEqual(
    evaluateWorldFreshness(
      known([]),
      PROPERTY,
      emptyWorldFreshnessPolicy(),
      1_000,
    ),
    { status: "unknown" },
  );
});

test("freshness policy parser rejects unbounded or selector-free rules", () => {
  const parsed = parseWorldFreshnessPolicy({
    rules: [
      { property: PROPERTY, maxAgeMs: 500 },
      { origin: "reported", sourceId: "adapter:b", maxAgeMs: 1_000 },
    ],
  });
  assert.equal(parsed.rules.length, 2);

  assert.throws(
    () =>
      parseWorldFreshnessPolicy({
        rules: [{ maxAgeMs: 500 }],
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
  assert.throws(
    () =>
      parseWorldFreshnessPolicy({
        rules: [{ property: PROPERTY, maxAgeMs: -1 }],
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
  assert.throws(
    () =>
      parseWorldFreshnessPolicy({
        rules: [{ property: PROPERTY, maxAgeMs: 1, extra: true }],
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
  assert.throws(
    () =>
      parseWorldFreshnessPolicy({
        rules: [{ origin: "guessed", maxAgeMs: 1 }],
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
});

test("subjectKind and recentAfterMs rules degrade entity freshness by observation age", () => {
  const policy = parseWorldFreshnessPolicy({
    rules: [
      {
        subjectKind: "entity",
        origin: "observed",
        recentAfterMs: 60_000,
        maxAgeMs: 300_000,
      },
    ],
  });
  const entitySubject = {
    kind: "entity" as const,
    worldId: "w-1",
    entityId: "entity:101",
  };
  const objectSubject = {
    kind: "object" as const,
    worldId: "w-1",
    objectId: "landmark:1",
  };

  for (const [label, now, subject, expected] of [
    ["entity within current window", 61_000, entitySubject, { status: "current", verifiedAt: 1_000 }],
    ["entity in recent window", 61_001, entitySubject, { status: "recent", verifiedAt: 1_000 }],
    ["entity at maxAgeMs boundary", 301_000, entitySubject, { status: "recent", verifiedAt: 1_000 }],
    ["entity past maxAgeMs (73 min)", 4_381_000, entitySubject, { status: "stale", lastVerifiedAt: 1_000 }],
    ["object unaffected by entity rule", 4_381_000, objectSubject, { status: "current", verifiedAt: 1_000 }],
    ["absent subject does not match subjectKind", 4_381_000, undefined, { status: "current", verifiedAt: 1_000 }],
  ] as const) {
    assert.deepEqual(
      evaluateWorldFreshness(known(), PROPERTY, policy, now, subject),
      expected,
      label,
    );
  }

  for (const [label, rule] of [
    ["invalid subjectKind", { subjectKind: "player", maxAgeMs: 100 }],
    ["negative recentAfterMs", { subjectKind: "entity", recentAfterMs: -1, maxAgeMs: 100 }],
    ["recentAfterMs exceeds maxAgeMs", { subjectKind: "entity", recentAfterMs: 200, maxAgeMs: 100 }],
  ] as const) {
    assert.throws(
      () => parseWorldFreshnessPolicy({ rules: [rule] }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
      label,
    );
  }
});

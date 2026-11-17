import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludens/cognitive-resources/contracts";
import {
  emptyWorldFreshnessPolicy,
  evaluateWorldFreshness,
  parseWorldFreshnessPolicy,
  type WorldFactAssertionRef,
  type WorldKnowledgeState,
  type WorldPropertyValue,
} from "@ludens/cognitive-resources/world";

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

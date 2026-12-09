import assert from "node:assert/strict";
import { test } from "node:test";

import {
  analyzeProjectEconomy,
  analyzeResourceEconomy,
  analyzeStockGap,
  assessBehavioralTrait,
  compareEconomicCandidates,
  createProject,
  createStockPolicy,
  decidePersonalProjectCandidate,
  inferBehavioralTraitCandidate,
  reviseBehavioralTrait,
  reviseStockPolicy,
  type EconomicCandidate,
  type PersonalProjectCandidate,
  type ResourceAmount,
  type ResourceAmountSource,
  type ResourceAssetSnapshot,
  type TraitEvidence,
} from "@ludensagent/cognitive-resources/cognition";
import { evidence, expectInvalid } from "./cognition-test-helpers.ts";

const STONE = {
  providerId: "world",
  resourceType: "material",
  resourceId: "stone",
};
const WOOD = {
  providerId: "world",
  resourceType: "material",
  resourceId: "wood",
};

function known(
  value: number,
  source: ResourceAmountSource,
  unit = "stone",
): ResourceAmount {
  return { status: "known", value, unit, source, evidence: [] };
}

function unknown(unit = "stone", reason = "unobserved"): ResourceAmount {
  return { status: "unknown", unit, reason, evidence: [] };
}

function snapshot(
  overrides: Partial<ResourceAssetSnapshot> = {},
): ResourceAssetSnapshot {
  return {
    id: "snapshot-1",
    resource: STONE,
    observed: known(100, "observed"),
    accessible: known(80, "accessible"),
    reserved: known(10, "reserved"),
    committed: known(20, "committed"),
    evidence: [evidence("inventory")],
    asOf: 1,
    ...overrides,
  };
}

function candidate(id: string): EconomicCandidate {
  return {
    id,
    label: id,
    resources: [{ resource: STONE, amount: known(10, "estimated") }],
    risks: [],
    benefits: [],
    assumptions: [],
    unknowns: [],
    evidence: [],
  };
}

function observation(
  id: string,
  kind: "supports" | "counters",
  context: string,
  externalConstraint?: string,
): TraitEvidence {
  return {
    id,
    kind,
    observation: id,
    context,
    ...(externalConstraint === undefined ? {} : { externalConstraint }),
    evidence: [evidence(id)],
    at: 1,
  };
}

test("P1 unknown availability reasons and use evidence stay honest", () => {
  const cases = [
    {
      id: "no accessible",
      value: snapshot({ accessible: undefined }),
      reason: "accessible",
    },
    {
      id: "unknown reserved",
      value: snapshot({ reserved: unknown() }),
      reason: "reserved",
    },
    {
      id: "unknown committed",
      value: snapshot({ committed: unknown() }),
      reason: "committed",
    },
    {
      id: "unit conflict",
      value: snapshot({ reserved: known(1, "reserved", "kg") }),
      reason: "units conflict",
    },
  ] as const;
  for (const entry of cases) {
    const assessment = analyzeResourceEconomy({
      snapshots: [entry.value],
      uses: [
        {
          id: "use-1",
          resource: STONE,
          purpose: "wall",
          evidence: [evidence("use")],
        },
      ],
    });
    assert.equal(assessment.availability[0]?.status, "unknown", entry.id);
    assert.equal(
      assessment.availability[0]?.reasons.some((reason) =>
        reason.includes(entry.reason),
      ),
      true,
      entry.id,
    );
    assert.equal(
      assessment.valuations[0]?.evidence.some((ref) => ref.id === "use"),
      true,
      entry.id,
    );
  }
  const explicit = analyzeResourceEconomy({
    snapshots: [
      snapshot({
        accessible: undefined,
        unknownReason: "provider did not observe",
      }),
    ],
  });
  assert.deepEqual(explicit.availability[0]?.reasons, [
    "provider did not observe",
  ]);
});

test("P1 reflects inventory increase/decrease, uses and stale snapshots", () => {
  const before = analyzeResourceEconomy({
    snapshots: [snapshot()],
    uses: [
      {
        id: "use-1",
        resource: STONE,
        purpose: "wall",
        evidence: [evidence("use")],
      },
    ],
    now: 10,
    staleAfterMs: 5,
  });
  const after = analyzeResourceEconomy({
    snapshots: [
      snapshot({
        observed: known(120, "observed"),
        accessible: known(100, "accessible"),
        asOf: 2,
      }),
    ],
  });
  assert.equal(before.availability[0]?.available, 50);
  assert.equal(before.availability[0]?.stale, true);
  assert.equal(before.uses.length, 1);
  assert.equal(after.availability[0]?.available, 70);
});

test("P4 time, unit, space and durability differences are explicit", () => {
  const comparison = compareEconomicCandidates([
    {
      ...candidate("a"),
      benefits: ["cheap"],
      time: { status: "known", value: 5, unit: "minute" },
      space: known(4, "estimated", "tile"),
      durability: "long",
    },
    {
      ...candidate("b"),
      resources: [{ resource: STONE, amount: known(10, "estimated", "kg") }],
      time: { status: "unknown", reason: "not estimated" },
    },
  ]);
  const alternative = comparison.opportunityCosts[0]!.alternatives[0]!;
  assert.equal(alternative.timeDifference, undefined);
  assert.equal(alternative.resourceDifferences[0]?.status, "unknown");
  assert.equal(comparison.candidates[0]?.space?.status, "known");
  assert.equal(comparison.candidates[0]?.durability, "long");
  assert.deepEqual(comparison.candidates[0]?.benefits, ["cheap"]);
  assert.equal(comparison.candidates[1]?.time?.status, "unknown");
});

test("P2 gaps cover unknown reserve, missing snapshot, units and protection", () => {
  const policyFor = (
    target: Record<string, unknown>,
  ) =>
    createStockPolicy({
      id: "policy-1",
      revision: {
        id: "rev-1",
        revision: "v1",
        status: "active",
        targets: [target as never],
        evidence: [],
        createdAt: 1,
      },
    });
  const cases = [
    {
      id: "unknown reserve",
      policy: policyFor({
        id: "t1",
        resource: STONE,
        reserve: unknown(),
      }),
      snapshots: [snapshot()],
      reason: "reserve",
    },
    {
      id: "missing snapshot",
      policy: policyFor({
        id: "t1",
        resource: STONE,
        reserve: known(10, "estimated"),
      }),
      snapshots: [],
      reason: "no resource snapshot",
    },
    {
      id: "unknown available",
      policy: policyFor({
        id: "t1",
        resource: STONE,
        reserve: known(10, "estimated"),
      }),
      snapshots: [snapshot({ accessible: unknown() })],
      reason: "accessible",
    },
    {
      id: "unit conflict",
      policy: policyFor({
        id: "t1",
        resource: STONE,
        reserve: known(10, "estimated", "kg"),
      }),
      snapshots: [snapshot()],
      reason: "units conflict",
    },
    {
      id: "unknown protected",
      policy: policyFor({
        id: "t1",
        resource: STONE,
        reserve: known(10, "estimated"),
        protected: unknown(),
      }),
      snapshots: [snapshot()],
      reason: "protected",
    },
    {
      id: "protected unit",
      policy: policyFor({
        id: "t1",
        resource: STONE,
        reserve: known(10, "estimated"),
        protected: known(1, "estimated", "kg"),
      }),
      snapshots: [snapshot()],
      reason: "protected reserve unit",
    },
  ] as const;
  for (const entry of cases) {
    const gap = analyzeStockGap(entry.policy, entry.snapshots).gaps[0];
    assert.equal(gap?.status, "unknown", entry.id);
    assert.equal(
      gap?.reason?.includes(entry.reason),
      true,
      `${entry.id}: ${gap?.reason}`,
    );
  }
  const satisfied = policyFor({
    id: "t1",
    resource: STONE,
    reserve: known(10, "estimated"),
  });
  assert.equal(
    analyzeStockGap(satisfied, [snapshot()]).gaps[0]?.status,
    "satisfied",
  );
  expectInvalid(
    () =>
      reviseStockPolicy(
        satisfied,
        {
          id: "rev-1",
          revision: "v1",
          status: "active",
          targets: [],
          evidence: [],
          createdAt: 2,
        },
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "revision.id",
    "duplicate policy revision id",
  );
});

test("P3 reports short, unknown and unit-conflict requirements", () => {
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    resourceRequirements: [
      {
        id: "short",
        resource: STONE,
        kind: "material",
        criticality: "required",
        quantity: { value: 100, unit: "stone" },
      },
      {
        id: "missing",
        resource: WOOD,
        kind: "material",
        criticality: "optional",
        quantity: { value: 1, unit: "wood" },
      },
      {
        id: "unknown",
        resource: STONE,
        kind: "material",
        criticality: "optional",
      },
      {
        id: "unit",
        resource: STONE,
        kind: "material",
        criticality: "optional",
        quantity: { value: 1, unit: "kg" },
      },
    ],
    at: 1,
  });
  const result = analyzeProjectEconomy({ project, snapshots: [snapshot()] });
  assert.equal(result.requirements[0]?.status, "short");
  assert.equal(result.requirements[1]?.status, "unknown");
  assert.equal(result.requirements[2]?.status, "unknown");
  assert.equal(result.requirements[3]?.status, "unknown");
  assert.equal(result.conflicts.length, 0);
});

test("P6 deferred candidates can still be decided late", () => {
  const candidate: PersonalProjectCandidate = {
    id: "personal-1",
    title: "Garden",
    interest: "curiosity",
    rationale: "try",
    expectedBenefits: [],
    status: "candidate",
    evidence: [],
    createdAt: 1,
  };
  const deferred = decidePersonalProjectCandidate(candidate, "deferred", {
    at: 2,
  });
  assert.equal(deferred.status, "deferred");
  const accepted = decidePersonalProjectCandidate(deferred, "accepted", {
    at: 3,
  });
  assert.equal(accepted.status, "accepted");
  expectInvalid(
    () =>
      decidePersonalProjectCandidate(accepted, "accepted", { at: 4 }),
    "candidate.status",
    "deciding an accepted candidate",
  );
  expectInvalid(
    () =>
      decidePersonalProjectCandidate(candidate, "accepted", { at: 0 }),
    "options.at",
    "decision before creation",
  );
});

test("economic results expose no action or goal-control surface", () => {
  const assessment = analyzeResourceEconomy({ snapshots: [snapshot()] });
  const policy = createStockPolicy({
    id: "policy-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "active",
      targets: [
        { id: "t1", resource: STONE, reserve: known(10, "estimated") },
      ],
      evidence: [],
      createdAt: 1,
    },
  });
  const gaps = analyzeStockGap(policy, [snapshot()]);
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    at: 1,
  });
  const economy = analyzeProjectEconomy({ project, snapshots: [snapshot()] });
  for (const value of [assessment, gaps, economy]) {
    for (const forbidden of ["execute", "acquire", "allocate", "setGoal"]) {
      assert.equal(Object.hasOwn(value, forbidden), false, forbidden);
    }
  }
  assert.equal(economy.projectStatus, project.status);
});

test("P7 traits can be explicitly revised with stale revision rejection", () => {
  const candidate = inferBehavioralTraitCandidate({
    id: "trait-1",
    revisionId: "rev-1",
    revisionLabel: "v1",
    name: "planning",
    statement: "plans",
    observations: [
      observation("o1", "supports", "a"),
      observation("o2", "supports", "b"),
    ],
    at: 1,
  });
  assert.ok(candidate !== undefined);
  const revised = reviseBehavioralTrait(
    candidate,
    {
      ...candidate.revisions[0]!,
      id: "rev-2",
      revision: "v2",
      status: "active",
      strength: 0.5,
      lastReviewedAt: 2,
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(assessBehavioralTrait(revised).status, "active");
  assert.equal(assessBehavioralTrait(revised).strength, 0.5);
  expectInvalid(
    () =>
      reviseBehavioralTrait(
        candidate,
        {
          ...candidate.revisions[0]!,
          id: "rev-3",
          revision: "v3",
        },
        { expectedCurrentRevisionId: "rev-2" },
      ),
    "options.expectedCurrentRevisionId",
    "stale trait revision",
  );
});

test("P4 computes a time difference when both units match", () => {
  const comparison = compareEconomicCandidates([
    {
      ...candidate("a"),
      benefits: ["cheap"],
      time: { status: "known", value: 5, unit: "minute" },
    },
    {
      ...candidate("b"),
      time: { status: "known", value: 3, unit: "minute" },
    },
  ]);
  assert.equal(
    comparison.opportunityCosts[0]?.alternatives[0]?.timeDifference,
    2,
  );
});
test("P3 skips unknown or unmapped commitments without inventing conflicts", () => {
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    at: 1,
  });
  const policy = createStockPolicy({
    id: "policy-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "active",
      targets: [
        {
          id: "t1",
          resource: STONE,
          reserve: known(60, "estimated"),
        },
      ],
      evidence: [],
      createdAt: 1,
    },
  });
  const result = analyzeProjectEconomy({
    project,
    snapshots: [snapshot()],
    policy,
    commitments: [
      {
        id: "unknown",
        resource: STONE,
        amount: unknown(),
        evidence: [],
      },
      {
        id: "unmapped",
        resource: WOOD,
        amount: known(5, "committed", "wood"),
        evidence: [],
      },
      {
        id: "unit",
        resource: STONE,
        amount: known(5, "committed", "kg"),
        evidence: [],
      },
      {
        id: "missing-snapshot",
        resource: WOOD,
        amount: known(5, "committed", "wood"),
        evidence: [],
      },
    ],
  });
  assert.equal(result.conflicts.length, 0);
});

test("P3 detects a commitment that drains an otherwise satisfied reserve", () => {
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    at: 1,
  });
  const policy = createStockPolicy({
    id: "policy-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "active",
      targets: [
        {
          id: "t1",
          resource: STONE,
          reserve: known(10, "estimated"),
        },
      ],
      evidence: [],
      createdAt: 1,
    },
  });
  const result = analyzeProjectEconomy({
    project,
    snapshots: [snapshot()],
    policy,
    commitments: [
      {
        id: "commitment-1",
        resource: STONE,
        amount: known(45, "committed"),
        evidence: [],
      },
    ],
  });
  assert.equal(result.conflicts.length, 1);
});

test("P6 decisions preserve optional note and evidence", () => {
  const candidate: PersonalProjectCandidate = {
    id: "personal-1",
    title: "Garden",
    interest: "curiosity",
    rationale: "try",
    expectedBenefits: [],
    traitRefs: ["trait-1"],
    context: "spring",
    status: "candidate",
    evidence: [],
    createdAt: 1,
  };
  const accepted = decidePersonalProjectCandidate(candidate, "accepted", {
    at: 2,
    note: "chosen",
    evidence: [evidence("decision")],
  });
  assert.equal(accepted.note, "chosen");
  assert.equal(accepted.evidence.length, 1);
  expectInvalid(
    () =>
      decidePersonalProjectCandidate(
        { ...accepted, status: "dismissed" },
        "accepted",
        { at: 3 },
      ),
    "candidate.status",
    "deciding a dismissed candidate",
  );
});

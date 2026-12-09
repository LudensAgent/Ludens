import assert from "node:assert/strict";
import { test } from "node:test";

import {
  analyzeProjectEconomy,
  analyzeResourceEconomy,
  analyzeStockGap,
  assessBehavioralTrait,
  compareEconomicCandidates,
  createBehavioralTrait,
  createPersonalProjectCandidate,
  createProject,
  createStockPolicy,
  decidePersonalProjectCandidate,
  economicMemoryCandidate,
  inferBehavioralTraitCandidate,
  reviseStockPolicy,
  type EconomicCandidate,
  type PersonalProjectCandidate,
  type ResourceAmount,
  type ResourceAmountSource,
  type ResourceAssetSnapshot,
  type TraitEvidence,
} from "@ludensagent/cognitive-resources/cognition";
import {
  evidence,
  expectInvalid,
} from "./cognition-test-helpers.ts";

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
  return {
    status: "known",
    value,
    unit,
    source,
    evidence: [],
  };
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

function candidate(
  id: string,
  overrides: Partial<EconomicCandidate> = {},
): EconomicCandidate {
  return {
    id,
    label: id,
    resources: [
      { resource: STONE, amount: known(10, "estimated") },
    ],
    risks: [],
    benefits: [],
    assumptions: [],
    unknowns: [],
    evidence: [evidence(`candidate-${id}`)],
    ...overrides,
  };
}

function traitEvidence(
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

test("P1 distinguishes observed, committed and unknown availability", () => {
  const assessment = analyzeResourceEconomy({
    snapshots: [
      snapshot(),
      snapshot({
        id: "snapshot-2",
        resource: WOOD,
        observed: known(10, "observed", "wood"),
        accessible: unknown("wood"),
        reserved: known(0, "reserved", "wood"),
        committed: known(0, "committed", "wood"),
      }),
      snapshot({
        id: "snapshot-3",
        resource: { ...STONE, resourceId: "stone-debt" },
        accessible: known(5, "accessible"),
        reserved: known(3, "reserved"),
        committed: known(3, "committed"),
      }),
    ],
  });
  const stone = assessment.availability.find(
    (entry) => entry.resource.resourceId === "stone" && entry.available === 50,
  );
  assert.equal(stone?.status, "known");
  assert.equal(
    assessment.availability.find(
      (entry) => entry.resource.resourceId === "wood",
    )?.status,
    "unknown",
  );
  assert.equal(
    assessment.availability.find(
      (entry) =>
        entry.resource.resourceId === "stone-debt" && entry.available === -1,
    )?.overCommitted,
    true,
  );
  assert.deepEqual(assessment.unknownResourceIds, ["wood"]);
  assert.equal(
    assessment.availability[0]?.available,
    50,
    "committed is not free",
  );
});

test("P1 keeps valuation factors as evidence without a hidden score", () => {
  const assessment = analyzeResourceEconomy({
    snapshots: [snapshot()],
    costFactors: [
      {
        id: "acq",
        resource: STONE,
        kind: "acquisition",
        amount: known(2, "estimated"),
        confidence: { kind: "unknown" },
        evidence: [evidence("acquisition")],
      },
      {
        id: "scarcity",
        resource: STONE,
        kind: "scarcity",
        confidence: { kind: "unknown" },
        evidence: [evidence("scarcity")],
      },
    ],
  });
  const valuation = assessment.valuations[0]!;
  assert.deepEqual(valuation.knownFactorIds, ["acq"]);
  assert.deepEqual(valuation.unknownFactorIds, ["scarcity"]);
  assert.equal(Object.hasOwn(valuation, "score"), false);
});

test("P4 reports cost differences and opportunity cost without ranking", () => {
  const comparison = compareEconomicCandidates([
    candidate("stone", {
      resources: [
        { resource: STONE, amount: known(10, "estimated") },
        { resource: WOOD, amount: unknown("wood") },
      ],
      risks: ["weather"],
      displaces: ["garden"],
    }),
    candidate("wood", {
      resources: [{ resource: STONE, amount: known(4, "estimated") }],
      risks: ["fire"],
    }),
  ]);
  assert.equal(Object.hasOwn(comparison, "best"), false);
  const stoneBreakdown = comparison.candidates.find(
    (entry) => entry.candidateId === "stone",
  );
  assert.deepEqual(stoneBreakdown?.displaces, ["garden"]);
  const stoneOpportunity = comparison.opportunityCosts.find(
    (entry) => entry.candidateId === "stone",
  )?.alternatives[0];
  const stoneDifference = stoneOpportunity?.resourceDifferences.find(
    (entry) => entry.resource.resourceId === "stone",
  );
  assert.equal(stoneDifference?.difference, 6);
  const woodDifference = stoneOpportunity?.resourceDifferences.find(
    (entry) => entry.resource.resourceId === "wood",
  );
  assert.equal(woodDifference?.status, "unknown");
  assert.deepEqual(stoneOpportunity?.riskDifferences, ["fire", "weather"]);
});

test("P2 reserve gaps are explicit, revisioned and never acquire", () => {
  const policy = createStockPolicy({
    id: "policy-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "active",
      targets: [
        {
          id: "target-1",
          resource: STONE,
          reserve: known(60, "estimated"),
          protected: known(20, "estimated"),
        },
      ],
      evidence: [evidence("policy")],
      createdAt: 1,
    },
  });
  const assessment = analyzeStockGap(policy, [snapshot()]);
  assert.equal(assessment.reminder, true);
  assert.equal(assessment.gaps[0]?.gap, 10);
  assert.equal(assessment.gaps[0]?.protectedGap, -30);
  assert.equal(Object.hasOwn(assessment, "acquire"), false);

  const paused = reviseStockPolicy(
    policy,
    {
      id: "rev-2",
      revision: "v2",
      status: "paused",
      targets: [
        {
          id: "target-1",
          resource: STONE,
          reserve: known(60, "estimated"),
        },
      ],
      evidence: [evidence("pause")],
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(analyzeStockGap(paused, [snapshot()]).reminder, false);
  expectInvalid(
    () =>
      reviseStockPolicy(
        policy,
        {
          id: "rev-3",
          revision: "v3",
          status: "active",
          targets: [],
          evidence: [],
          createdAt: 3,
        },
        { expectedCurrentRevisionId: "rev-2" },
      ),
    "options.expectedCurrentRevisionId",
    "duplicate revision id",
  );
});

test("P3 links project demand and commitments without changing project status", () => {
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    resourceRequirements: [
      {
        id: "req-stone",
        resource: STONE,
        kind: "material",
        criticality: "required",
        quantity: { value: 40, unit: "stone" },
      },
      {
        id: "req-wood",
        resource: WOOD,
        kind: "material",
        criticality: "required",
        quantity: { value: 10, unit: "wood" },
      },
    ],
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
          id: "target-1",
          resource: STONE,
          reserve: known(60, "estimated"),
        },
      ],
      evidence: [evidence("policy")],
      createdAt: 1,
    },
  });
  const economy = analyzeProjectEconomy({
    project,
    snapshots: [
      snapshot(),
      snapshot({
        id: "snapshot-wood",
        resource: WOOD,
        accessible: unknown("wood"),
        reserved: known(0, "reserved", "wood"),
        committed: known(0, "committed", "wood"),
      }),
    ],
    policy,
    commitments: [
      {
        id: "commitment-1",
        resource: STONE,
        amount: known(30, "committed"),
        evidence: [evidence("commitment")],
      },
    ],
  });
  assert.equal(economy.projectStatus, project.status);
  assert.equal(
    economy.requirements.find((entry) => entry.requirementId === "req-stone")
      ?.status,
    "covered",
  );
  assert.equal(
    economy.requirements.find((entry) => entry.requirementId === "req-wood")
      ?.status,
    "unknown",
  );
  assert.equal(economy.conflicts.length, 1);
});

test("P5 forms a Memory candidate without writing or rewriting history", () => {
  const experience = {
    id: "exp-1",
    kind: "acquisition" as const,
    summary: "acquired 10 stone",
    facts: [evidence("acquisition")],
    rationale: "needed for wall",
    claim: "interpretation" as const,
    provenance: {
      kind: "adapter_report" as const,
      recordedAt: 1,
      sourceId: "adapter",
    },
    occurredAt: 1,
    scope: { type: "project" as const, projectId: "project-1" },
  };
  const candidate = economicMemoryCandidate(experience);
  assert.equal(candidate.kind, "experience");
  assert.equal(candidate.category, "economic:acquisition");
  assert.deepEqual(candidate.evidenceRefs, experience.facts);
  assert.equal(candidate.content.includes("rationale"), true);
  assert.equal(Object.hasOwn(candidate, "idempotencyKey"), false);
  const minimal = economicMemoryCandidate({
    ...experience,
    id: "exp-minimal",
    claim: "interpretation",
    rationale: undefined,
    hypothesis: undefined,
  });
  assert.equal(minimal.content.includes("rationale"), false);
  assert.equal(minimal.content.includes("hypothesis"), false);
  expectInvalid(
    () =>
      economicMemoryCandidate({
        ...experience,
        claim: "fact",
        rationale: undefined,
        hypothesis: "stone will always be cheap",
      }),
    "experience.hypothesis",
    "fact with hypothesis",
  );
});

test("P5 experience revises valuation through new evidence, not history", () => {
  const baseFactor = {
    id: "factor-1",
    resource: STONE,
    kind: "scarcity" as const,
    amount: known(1, "estimated"),
    confidence: { kind: "unknown" as const },
    evidence: [evidence("old")],
  };
  const base = analyzeResourceEconomy({
    snapshots: [snapshot()],
    costFactors: [baseFactor],
  });
  const oldEvidence = [...base.valuations[0]!.evidence];
  const experience = economicMemoryCandidate({
    id: "exp-correction",
    kind: "valuation-correction",
    summary: "stone was scarcer than estimated",
    facts: [evidence("new")],
    claim: "interpretation",
    provenance: {
      kind: "agent_experience",
      recordedAt: 2,
      sourceId: "agent",
    },
    occurredAt: 2,
    scope: { type: "project", projectId: "project-1" },
  });
  const revised = analyzeResourceEconomy({
    snapshots: [snapshot()],
    costFactors: [
      baseFactor,
      {
        id: "factor-2",
        resource: STONE,
        kind: "scarcity",
        confidence: { kind: "qualitative", level: "low" },
        evidence: experience.evidenceRefs ?? [],
      },
    ],
  });
  assert.deepEqual(base.valuations[0]!.evidence, oldEvidence);
  assert.equal(
    revised.valuations[0]!.evidence.some((ref) => ref.id === "new"),
    true,
  );
  assert.equal(revised.valuations[0]!.unknownFactorIds.includes("factor-2"), true);
});

test("P6 personal project decisions are explicit and reuse no project lifecycle", () => {
  const candidate: PersonalProjectCandidate = {
    id: "personal-1",
    title: "Build a garden",
    interest: "gardening",
    rationale: "curiosity",
    expectedBenefits: ["enjoyment"],
    status: "candidate",
    evidence: [evidence("interest")],
    createdAt: 1,
  };
  const created = createPersonalProjectCandidate(candidate);
  assert.equal(created.status, "candidate");
  const accepted = decidePersonalProjectCandidate(candidate, "accepted", {
    at: 2,
  });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.decidedAt, 2);
  const dismissed = decidePersonalProjectCandidate(candidate, "dismissed", {
    at: 2,
  });
  assert.equal(dismissed.status, "dismissed");
  expectInvalid(
    () =>
      createPersonalProjectCandidate({
        ...candidate,
        status: "accepted",
        decidedAt: 2,
      }),
    "candidate.status",
    "pre-accepted candidate",
  );
});

test("P7 infers revisable traits from multiple contexts with counter-evidence", () => {
  const candidate = inferBehavioralTraitCandidate({
    id: "trait-1",
    revisionId: "rev-1",
    revisionLabel: "v1",
    name: "planning",
    statement: "tends to plan before building",
    observations: [
      traitEvidence("o1", "supports", "base"),
      traitEvidence("o2", "supports", "mine"),
      traitEvidence("o3", "counters", "cave"),
      traitEvidence("o4", "supports", "storm", "weather"),
    ],
    at: 3,
  });
  assert.ok(candidate !== undefined);
  const revision = candidate.revisions[0]!;
  assert.equal(revision.status, "candidate");
  assert.equal(revision.supporting.length, 2);
  assert.equal(revision.counter.length, 1);
  assert.deepEqual(revision.contexts, ["base", "mine"]);
  const assessment = assessBehavioralTrait(candidate);
  assert.equal(assessment.status, "candidate");
  assert.equal(assessment.supporting, 2);
  assert.equal(assessment.counter, 1);

  assert.equal(
    inferBehavioralTraitCandidate({
      id: "trait-2",
      revisionId: "rev-1",
      revisionLabel: "v1",
      name: "single",
      statement: "one behavior",
      observations: [traitEvidence("o1", "supports", "base")],
      at: 3,
    }),
    undefined,
  );
  assert.equal(
    inferBehavioralTraitCandidate({
      id: "trait-3",
      revisionId: "rev-1",
      revisionLabel: "v1",
      name: "constrained",
      statement: "weather forced it",
      observations: [
        traitEvidence("o1", "supports", "base", "weather"),
        traitEvidence("o2", "supports", "mine", "weather"),
      ],
      at: 3,
    }),
    undefined,
  );
});

test("economic parsers reject unknown fields and unknown-as-zero", () => {
  expectInvalid(
    () =>
      createStockPolicy({
        id: "policy-1",
        revision: {
          id: "rev-1",
          revision: "v1",
          status: "active",
          targets: [],
          evidence: [],
          createdAt: 1,
          extra: true,
        } as never,
      }),
    "revision.extra",
    "unknown policy field",
  );
  expectInvalid(
    () =>
      analyzeResourceEconomy({
        snapshots: [
          snapshot({
            accessible: {
              status: "unknown",
              value: 0,
              unit: "stone",
              evidence: [],
            } as never,
          }),
        ],
      }),
    "snapshots[0].accessible.value",
    "unknown with a zero value",
  );
});
test("P5 preserves hypothesis, confidence and related ids without promoting facts", () => {
  const candidate = economicMemoryCandidate({
    id: "exp-2",
    kind: "valuation-correction",
    summary: "stone may stay scarce",
    facts: [evidence("scarce")],
    rationale: "observed two shortages",
    hypothesis: "scarcity persists",
    claim: "hypothesis",
    provenance: {
      kind: "agent_experience",
      recordedAt: 2,
      sourceId: "agent",
    },
    occurredAt: 2,
    scope: { type: "project", projectId: "project-1" },
    confidence: { kind: "qualitative", level: "low" },
    relatedEntityIds: ["stone"],
    relatedGoalIds: ["goal-1"],
  });
  assert.equal(candidate.content.includes("hypothesis"), true);
  assert.deepEqual(candidate.relatedEntityIds, ["stone"]);
  assert.deepEqual(candidate.relatedGoalIds, ["goal-1"]);
  assert.deepEqual(candidate.confidence, {
    kind: "qualitative",
    level: "low",
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseBehavioralTrait,
  parseBehavioralTraitRevision,
  parseEconomicCandidate,
  parseEconomicExperience,
  parsePersonalProjectCandidate,
  parseProjectCommitment,
  parseResourceAmount,
  parseResourceAssetSnapshot,
  parseResourceCostFactor,
  parseResourceUseFact,
  parseStockPolicy,
  parseStockPolicyRevision,
  parseStockTarget,
  parseTraitEvidence,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import { analyzeResourceEconomy } from "@ludensagent/cognitive-resources/cognition";
import { evidence, expectInvalid } from "./cognition-test-helpers.ts";

const STONE = {
  providerId: "world",
  resourceType: "material",
  resourceId: "stone",
};

test("economic parsers accept complete optional shapes", () => {
  const amount = parseResourceAmount({
    status: "known",
    value: 1,
    unit: "stone",
    source: "accessible",
    evidence: [],
  });
  assert.equal(amount.status, "known");

  const use = parseResourceUseFact({
    id: "use-1",
    resource: STONE,
    purpose: "wall",
    transformation: {
      inputs: [amount],
      outputs: [],
    },
    evidence: [],
  });
  assert.equal(use.transformation?.inputs.length, 1);

  const cost = parseResourceCostFactor({
    id: "factor-1",
    resource: STONE,
    kind: "scarcity",
    amount: { status: "unknown", reason: "unknown", evidence: [] },
    description: "scarce",
    confidence: { kind: "unknown" },
    evidence: [],
  });
  assert.equal(cost.description, "scarce");

  const candidate = parseEconomicCandidate({
    id: "candidate-1",
    label: "candidate",
    resources: [],
    time: { status: "unknown", reason: "not estimated" },
    risks: [],
    benefits: [],
    assumptions: [],
    unknowns: [],
    evidence: [],
  });
  assert.equal(candidate.time?.status, "unknown");

  const stockTarget = parseStockTarget({
    id: "target-1",
    resource: STONE,
    reserve: amount,
    protected: { status: "unknown", reason: "unknown", evidence: [] },
    note: "keep",
  });
  assert.equal(stockTarget.note, "keep");

  const policyRevision = parseStockPolicyRevision({
    id: "rev-1",
    revision: "v1",
    status: "paused",
    targets: [stockTarget],
    evidence: [],
    createdAt: 1,
  });
  const policy = parseStockPolicy({
    id: "policy-1",
    revisions: [policyRevision],
    currentRevisionId: "rev-1",
  });
  assert.equal(policy.revisions.length, 1);

  const experience = parseEconomicExperience({
    id: "exp-1",
    kind: "valuation-correction",
    summary: "corrected",
    facts: [evidence("fact")],
    rationale: "reason",
    hypothesis: "hypothesis",
    claim: "hypothesis",
    provenance: {
      kind: "agent_experience",
      recordedAt: 1,
      sourceId: "agent",
    },
    occurredAt: 1,
    scope: { type: "project", projectId: "project-1" },
    confidence: { kind: "qualitative", level: "low" },
    relatedEntityIds: ["stone"],
    relatedGoalIds: ["goal-1"],
  });
  assert.equal(experience.relatedGoalIds?.[0], "goal-1");

  const traitEvidence = parseTraitEvidence({
    id: "evidence-1",
    kind: "supports",
    observation: "planned",
    context: "base",
    externalConstraint: "weather",
    evidence: [evidence("evidence-1")],
    at: 1,
  });
  const traitRevision = parseBehavioralTraitRevision({
    id: "rev-1",
    revision: "v1",
    name: "planning",
    statement: "plans",
    status: "candidate",
    supporting: [
      { ...traitEvidence, externalConstraint: undefined },
      {
        ...traitEvidence,
        id: "evidence-2",
        context: "mine",
        externalConstraint: undefined,
        evidence: [evidence("evidence-2")],
      },
    ],
    counter: [],
    contexts: ["base", "mine"],
    confidence: { kind: "unknown" },
    strength: 1,
    lastReviewedAt: 1,
    sourceRefs: [],
    evidence: [],
    createdAt: 1,
  });
  const trait = parseBehavioralTrait({
    id: "trait-1",
    revisions: [traitRevision],
    currentRevisionId: "rev-1",
  });
  assert.equal(trait.id, "trait-1");

  const commitment = parseProjectCommitment({
    id: "commitment-1",
    resource: STONE,
    amount,
    evidence: [],
  });
  assert.equal(commitment.id, "commitment-1");
});

test("economic parsers reject malformed amounts, snapshots and times", () => {
  const cases: readonly {
    readonly id: string;
    readonly action: () => unknown;
    readonly path: string;
  }[] = [
    {
      id: "unknown with source",
      action: () =>
        parseResourceAmount({
          status: "unknown",
          source: "observed",
          evidence: [],
        }),
      path: "amount.value",
    },
    {
      id: "known with reason",
      action: () =>
        parseResourceAmount({
          status: "known",
          value: 1,
          unit: "stone",
          source: "observed",
          reason: "why",
          evidence: [],
        }),
      path: "amount.reason",
    },
    {
      id: "bad source",
      action: () =>
        parseResourceAmount({
          status: "known",
          value: 1,
          unit: "stone",
          source: "invented",
          evidence: [],
        }),
      path: "amount.source",
    },
    {
      id: "empty snapshot",
      action: () =>
        parseResourceAssetSnapshot({
          id: "s",
          resource: STONE,
          evidence: [],
          asOf: 1,
        }),
      path: "snapshot.unknownReason",
    },
    {
      id: "source mismatch",
      action: () =>
        parseResourceAssetSnapshot({
          id: "s",
          resource: STONE,
          accessible: {
            status: "known",
            value: 1,
            unit: "stone",
            source: "observed",
            evidence: [],
          },
          evidence: [],
          asOf: 1,
        }),
      path: "snapshot.accessible.source",
    },
    {
      id: "bad transformation",
      action: () =>
        parseResourceUseFact({
          id: "u",
          resource: STONE,
          purpose: "x",
          transformation: { inputs: [], outputs: [], extra: true },
          evidence: [],
        }),
      path: "use.transformation.extra",
    },
    {
      id: "bad cost confidence",
      action: () =>
        parseResourceCostFactor({
          id: "f",
          resource: STONE,
          kind: "scarcity",
          confidence: { kind: "numeric", value: 2 },
          evidence: [],
        }),
      path: "costFactor.confidence.value",
    },
    {
      id: "unknown time with value",
      action: () =>
        parseEconomicCandidate({
          id: "c",
          label: "c",
          resources: [],
          time: { status: "unknown", value: 1 },
          risks: [],
          benefits: [],
          assumptions: [],
          unknowns: [],
          evidence: [],
        }),
      path: "candidate.time.value",
    },
    {
      id: "known time with reason",
      action: () =>
        parseEconomicCandidate({
          id: "c",
          label: "c",
          resources: [],
          time: { status: "known", value: 1, unit: "min", reason: "x" },
          risks: [],
          benefits: [],
          assumptions: [],
          unknowns: [],
          evidence: [],
        }),
      path: "candidate.time.reason",
    },
    {
      id: "duplicate target",
      action: () =>
        parseStockPolicyRevision({
          id: "rev",
          revision: "v1",
          status: "active",
          targets: [
            {
              id: "t",
              resource: STONE,
              reserve: { status: "unknown", evidence: [] },
            },
            {
              id: "t",
              resource: STONE,
              reserve: { status: "unknown", evidence: [] },
            },
          ],
          evidence: [],
          createdAt: 1,
        }),
      path: "stockPolicyRevision.targets[1].id",
    },
    {
      id: "bad trait kind",
      action: () =>
        parseTraitEvidence({
          id: "e",
          kind: "maybe",
          observation: "x",
          context: "c",
          evidence: [],
          at: 1,
        }),
      path: "traitEvidence.kind",
    },
    {
      id: "trait without support",
      action: () =>
        parseBehavioralTraitRevision({
          id: "rev",
          revision: "v1",
          name: "n",
          statement: "s",
          status: "candidate",
          supporting: [],
          counter: [],
          contexts: [],
          confidence: { kind: "unknown" },
          lastReviewedAt: 1,
          sourceRefs: [],
          evidence: [],
          createdAt: 1,
        }),
      path: "traitRevision.supporting",
    },
    {
      id: "candidate duplicate resources",
      action: () =>
        parseEconomicCandidate({
          id: "c",
          label: "c",
          resources: [
            { resource: STONE },
            { resource: STONE },
          ],
          risks: [],
          benefits: [],
          assumptions: [],
          unknowns: [],
          evidence: [],
        }),
      path: "candidate.resources[1].resource",
    },
    {
      id: "candidate missing benefits",
      action: () =>
        parseEconomicCandidate({
          id: "c",
          label: "c",
          resources: [],
          risks: [],
          assumptions: [],
          unknowns: [],
          evidence: [],
        } as never),
      path: "candidate.benefits",
    },
    {
      id: "trait one support",
      action: () =>
        parseBehavioralTraitRevision({
          id: "rev",
          revision: "v1",
          name: "n",
          statement: "s",
          status: "candidate",
          supporting: [
            {
              id: "e",
              kind: "supports",
              observation: "x",
              context: "one",
              evidence: [evidence("e")],
              at: 1,
            },
          ],
          counter: [],
          contexts: ["one"],
          confidence: { kind: "unknown" },
          lastReviewedAt: 1,
          sourceRefs: [],
          evidence: [],
          createdAt: 1,
        }),
      path: "traitRevision.supporting",
    },
    {
      id: "trait same context",
      action: () =>
        parseBehavioralTraitRevision({
          id: "rev",
          revision: "v1",
          name: "n",
          statement: "s",
          status: "candidate",
          supporting: [
            {
              id: "e1",
              kind: "supports",
              observation: "x",
              context: "a",
              evidence: [evidence("e1")],
              at: 1,
            },
            {
              id: "e2",
              kind: "supports",
              observation: "y",
              context: "a",
              evidence: [evidence("e2")],
              at: 1,
            },
          ],
          counter: [],
          contexts: ["a"],
          confidence: { kind: "unknown" },
          lastReviewedAt: 1,
          sourceRefs: [],
          evidence: [],
          createdAt: 1,
        }),
      path: "traitRevision.supporting",
    },
    {
      id: "trait constrained support",
      action: () =>
        parseBehavioralTraitRevision({
          id: "rev",
          revision: "v1",
          name: "n",
          statement: "s",
          status: "candidate",
          supporting: [
            {
              id: "e1",
              kind: "supports",
              observation: "x",
              context: "a",
              externalConstraint: "weather",
              evidence: [evidence("e1")],
              at: 1,
            },
            {
              id: "e2",
              kind: "supports",
              observation: "y",
              context: "b",
              evidence: [evidence("e2")],
              at: 1,
            },
          ],
          counter: [],
          contexts: ["a", "b"],
          confidence: { kind: "unknown" },
          lastReviewedAt: 1,
          sourceRefs: [],
          evidence: [],
          createdAt: 1,
        }),
      path: "traitRevision.supporting",
    },
    {
      id: "policy missing root",
      action: () =>
        parseStockPolicy({
          id: "policy",
          revisions: [],
          currentRevisionId: "rev",
        }),
      path: "stockPolicy.revisions",
    },
    {
      id: "experience without facts",
      action: () =>
        parseEconomicExperience({
          id: "exp",
          kind: "acquisition",
          summary: "x",
          facts: [],
          claim: "interpretation",
          provenance: {
            kind: "adapter_report",
            recordedAt: 1,
          },
          occurredAt: 1,
          scope: { type: "global" },
        }),
      path: "experience.facts",
    },
    {
      id: "accepted without decision time",
      action: () =>
        parsePersonalProjectCandidate({
          id: "p",
          title: "t",
          interest: "i",
          rationale: "r",
          expectedBenefits: [],
          status: "accepted",
          evidence: [],
          createdAt: 1,
        }),
      path: "candidate.decidedAt",
    },
    {
      id: "negative stale window",
      action: () =>
        analyzeResourceEconomy({
          snapshots: [],
          now: 1,
          staleAfterMs: -1,
        }),
      path: "now/staleAfterMs",
    },
    {
      id: "duplicate policy target resource",
      action: () =>
        parseStockPolicyRevision({
          id: "rev",
          revision: "v1",
          status: "active",
          targets: [
            {
              id: "t1",
              resource: STONE,
              reserve: { status: "unknown", evidence: [] },
            },
            {
              id: "t2",
              resource: STONE,
              reserve: { status: "unknown", evidence: [] },
            },
          ],
          evidence: [],
          createdAt: 1,
        }),
      path: "stockPolicyRevision.targets[1].resource",
    },
    {
      id: "fact with rationale",
      action: () =>
        parseEconomicExperience({
          id: "exp",
          kind: "acquisition",
          summary: "x",
          facts: [evidence("f")],
          rationale: "reason",
          claim: "fact",
          provenance: { kind: "adapter_report", recordedAt: 1 },
          occurredAt: 1,
          scope: { type: "global" },
        }),
      path: "experience.rationale",
    },
    {
      id: "candidate with decidedAt",
      action: () =>
        parsePersonalProjectCandidate({
          id: "p",
          title: "t",
          interest: "i",
          rationale: "r",
          expectedBenefits: [],
          status: "candidate",
          evidence: [],
          createdAt: 1,
          decidedAt: 2,
        }),
      path: "candidate.decidedAt",
    },
    {
      id: "decision before creation",
      action: () =>
        parsePersonalProjectCandidate({
          id: "p",
          title: "t",
          interest: "i",
          rationale: "r",
          expectedBenefits: [],
          status: "accepted",
          evidence: [],
          createdAt: 2,
          decidedAt: 1,
        }),
      path: "candidate.decidedAt",
    },
    {
      id: "undeclared support context",
      action: () =>
        parseBehavioralTraitRevision({
          id: "rev",
          revision: "v1",
          name: "n",
          statement: "s",
          status: "candidate",
          supporting: [
            {
              id: "e1",
              kind: "supports",
              observation: "x",
              context: "a",
              evidence: [evidence("e1")],
              at: 1,
            },
            {
              id: "e2",
              kind: "supports",
              observation: "y",
              context: "b",
              evidence: [evidence("e2")],
              at: 1,
            },
          ],
          counter: [],
          contexts: ["a"],
          confidence: { kind: "unknown" },
          lastReviewedAt: 1,
          sourceRefs: [],
          evidence: [],
          createdAt: 1,
        }),
      path: "traitRevision.contexts",
    },
    {
      id: "non-finite stale window",
      action: () =>
        analyzeResourceEconomy({
          snapshots: [],
          now: Number.POSITIVE_INFINITY,
          staleAfterMs: 0,
        }),
      path: "now/staleAfterMs",
    },
    {
      id: "duplicate snapshot id",
      action: () =>
        analyzeResourceEconomy({
          snapshots: [
            {
              id: "same",
              resource: STONE,
              accessible: {
                status: "known",
                value: 1,
                unit: "stone",
                source: "accessible",
                evidence: [],
              },
              reserved: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "reserved",
                evidence: [],
              },
              committed: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "committed",
                evidence: [],
              },
              evidence: [],
              asOf: 1,
            },
            {
              id: "same",
              resource: { ...STONE, resourceId: "wood" },
              accessible: {
                status: "known",
                value: 1,
                unit: "stone",
                source: "accessible",
                evidence: [],
              },
              reserved: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "reserved",
                evidence: [],
              },
              committed: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "committed",
                evidence: [],
              },
              evidence: [],
              asOf: 1,
            },
          ],
        }),
      path: "snapshots[1].id",
    },
    {
      id: "duplicate snapshot resource",
      action: () =>
        analyzeResourceEconomy({
          snapshots: [
            {
              id: "one",
              resource: STONE,
              accessible: {
                status: "known",
                value: 1,
                unit: "stone",
                source: "accessible",
                evidence: [],
              },
              reserved: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "reserved",
                evidence: [],
              },
              committed: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "committed",
                evidence: [],
              },
              evidence: [],
              asOf: 1,
            },
            {
              id: "two",
              resource: STONE,
              accessible: {
                status: "known",
                value: 1,
                unit: "stone",
                source: "accessible",
                evidence: [],
              },
              reserved: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "reserved",
                evidence: [],
              },
              committed: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "committed",
                evidence: [],
              },
              evidence: [],
              asOf: 1,
            },
          ],
        }),
      path: "snapshots[1].resource",
    },
    {
      id: "stale options incomplete",
      action: () =>
        analyzeResourceEconomy({
          snapshots: [
            {
              id: "s",
              resource: STONE,
              accessible: {
                status: "known",
                value: 1,
                unit: "stone",
                source: "accessible",
                evidence: [],
              },
              reserved: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "reserved",
                evidence: [],
              },
              committed: {
                status: "known",
                value: 0,
                unit: "stone",
                source: "committed",
                evidence: [],
              },
              evidence: [],
              asOf: 1,
            },
          ],
          now: 2,
        }),
      path: "now/staleAfterMs",
    },
    {
      id: "fact with hypothesis",
      action: () =>
        parseEconomicExperience({
          id: "exp",
          kind: "acquisition",
          summary: "x",
          facts: [evidence("f")],
          hypothesis: "h",
          claim: "fact",
          provenance: {
            kind: "adapter_report",
            recordedAt: 1,
          },
          occurredAt: 1,
          scope: { type: "global" },
        }),
      path: "experience.hypothesis",
    },
  ];
  for (const entry of cases) {
    expectInvalid(entry.action, entry.path, entry.id);
  }
});

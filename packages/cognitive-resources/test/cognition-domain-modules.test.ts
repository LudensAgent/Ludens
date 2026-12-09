import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_COGNITIVE_BUDGET,
  createBehavioralTrait,
  createCognitiveRegistry,
  createEconomicCognitionModule,
  createEnvironmentCognitionModule,
  createPersonalProjectCandidate,
  createProject,
  createStockPolicy,
  type EconomicCandidate,
} from "@ludensagent/cognitive-resources/cognition";
import { parseCognitiveDomainResults } from "@ludensagent/cognitive-resources/cognition/contracts/validation";
import { evidence, expectInvalid } from "./cognition-test-helpers.ts";
import {
  behavioralTrait,
  stockPolicy,
} from "./cognition-asset-helpers.ts";

const SCOPE = { type: "global" as const };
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

test("candidate context reports unknown costs and identifies omitted details within the requested budget", async () => {
  const candidate: EconomicCandidate = {
    id: "one", label: "First", resources: [], risks: [], benefits: [], assumptions: [], unknowns: [], evidence: [],
  };
  const options = createEconomicCognitionModule({ readState: () => ({
    snapshots: [], candidates: [
      { ...candidate, resources: [{ resource: STONE }], time: { status: "unknown", reason: "unmeasured" },
        space: { status: "unknown", evidence: [] } },
      { ...candidate, id: "two", label: "Second", time: { status: "unknown" }, benefits: ["a".repeat(2_000)] },
    ],
  }) });
  for (const maxCandidates of [1, 8]) {
    const result = await options.contributeContext({
      context: { scope: SCOPE }, topic: "compare", budget: { ...DEFAULT_COGNITIVE_BUDGET, maxCandidates },
    });
    assert.equal(result.diagnostics?.truncated, true);
    assert.equal(result.diagnostics?.completeness, "partial");
    assert.equal(result.findings.length, maxCandidates === 1 ? 1 : 5);
    assert.match(result.findings[0]!.summary, /time unknown \(unmeasured\), space unknown/);
    if (maxCandidates === 8) {
      assert.match(result.findings[1]!.summary, /time difference unknown/);
      assert.match(result.findings[2]!.summary, /time unknown, benefits a.*…$/);
      assert.equal(result.findings[2]!.summary.length, 2_000);
    }
  }
  const evaluation = await options.evaluate({
    context: { scope: SCOPE }, subject: { kind: "project", projectId: "comparison" },
  });
  assert.equal(evaluation.status, "partial");
  assert.deepEqual(evaluation.findings.filter((row) => row.kind === "economic.candidate.unknown")
    .map((row) => row.summary), ["3 unknown(s) remain for First", "1 unknown(s) remain for Second"]);
});

test("economic cognition module composes P1 behind the registry", async () => {
  const module = createEconomicCognitionModule({
    readState: () => ({
      snapshots: [
        {
          id: "stone",
          resource: STONE,
          accessible: {
            status: "known",
            value: 5,
            unit: "stone",
            source: "accessible",
            evidence: [evidence("inventory")],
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
            value: 1,
            unit: "stone",
            source: "committed",
            evidence: [],
          },
          evidence: [],
          asOf: 1,
        },
        {
          id: "wood",
          resource: WOOD,
          unknownReason: "storage not observed",
          evidence: [evidence("unknown")],
          asOf: 1,
        },
      ],
    }),
  });
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(module);
  await registry.initialize("economics");
  registry.activate("economics");

  const contribution = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "supplies",
  });
  assert.equal(contribution.diagnostics.completeness, "partial");
  assert.deepEqual(contribution.findings.map((finding) => finding.kind).sort(),
    ["economic.availability.known", "economic.availability.unknown"]);
  const holding = contribution.findings.find((finding) => finding.kind === "economic.availability.known");
  assert.match(holding!.summary, /4 stone available/);
  assert.ok(holding!.references.some((ref) => ref.id === evidence("inventory").id));

  const evaluation = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.status, "partial");
  assert.equal(evaluation.domainResults?.[0]?.result.kind, "economic");
  // No action surface is exposed by the module or the aggregate.
  assert.equal(Object.hasOwn(module, "gather"), false);
  assert.equal(Object.hasOwn(evaluation, "allocate"), false);
});

test("economic module reports known holdings without inventing shortages", async () => {
  const module = createEconomicCognitionModule({
    readState: () => ({
      snapshots: [
        {
          id: "stone",
          resource: STONE,
          accessible: {
            status: "known",
            value: 5,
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
      uses: [],
      costFactors: [],
      stockPolicy: stockPolicy(),
    }),
  });
  const contribution = await module.contributeContext({
    context: { scope: SCOPE },
    topic: "supplies",
  });
  assert.deepEqual(contribution.findings.map((finding) => finding.kind), ["economic.availability.known"]);
  assert.match(contribution.findings[0]!.summary, /5 stone available/);
  assert.ok(contribution.summary.includes("stock policy attached"));
  assert.equal(contribution.diagnostics, undefined);
  const evaluation = await module.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.status, "complete");
  assert.deepEqual(evaluation.confidence, {
    kind: "qualitative",
    level: "medium",
  });
});

test("economic module surfaces non-satisfied stock gaps", async () => {
  const snapshot = {
    id: "stone",
    resource: STONE,
    accessible: {
      status: "known" as const,
      value: 0,
      unit: "stone",
      source: "accessible" as const,
      evidence: [],
    },
    reserved: {
      status: "known" as const,
      value: 0,
      unit: "stone",
      source: "reserved" as const,
      evidence: [],
    },
    committed: {
      status: "known" as const,
      value: 0,
      unit: "stone",
      source: "committed" as const,
      evidence: [],
    },
    evidence: [],
    asOf: 1,
  };
  const module = createEconomicCognitionModule({
    readState: () => ({
      snapshots: [
        snapshot,
        {
          id: "wood",
          resource: WOOD,
          accessible: {
            status: "known" as const,
            value: 10,
            unit: "wood",
            source: "accessible" as const,
            evidence: [],
          },
          reserved: {
            status: "known" as const,
            value: 0,
            unit: "wood",
            source: "reserved" as const,
            evidence: [],
          },
          committed: {
            status: "known" as const,
            value: 0,
            unit: "wood",
            source: "committed" as const,
            evidence: [],
          },
          evidence: [],
          asOf: 1,
        },
      ],
      stockPolicy: createStockPolicy({
        id: "policy-gap",
        revision: {
          id: "policy-gap-r1",
          revision: "v1",
          status: "active",
          targets: [
            {
              id: "target-stone",
              resource: STONE,
              reserve: {
                status: "known",
                value: 10,
                unit: "stone",
                source: "reserved",
                evidence: [evidence("reserve")],
              },
            },
            {
              id: "target-wood",
              resource: WOOD,
              reserve: {
                status: "known",
                value: 1,
                unit: "wood",
                source: "reserved",
                evidence: [],
              },
            },
          ],
          evidence: [evidence("policy")],
          createdAt: 1,
        },
      }),
    }),
  });
  const contribution = await module.contributeContext({
    context: { scope: SCOPE },
    topic: "supplies",
  });
  assert.ok(contribution.summary.includes("stock policy attached"));
  assert.ok(
    contribution.findings.some((finding) =>
      finding.kind.startsWith("economic.stock."),
    ),
  );
  assert.match(contribution.findings.find((row) => row.kind === "economic.stock.known")!.summary, /reserve 10 stone.*0 available.*short 10/);
  assert.match(contribution.findings.find((row) => row.kind === "economic.stock.satisfied")!.summary, /reserve 1 wood.*10 available.*surplus 9/);
  // A known shortage is information, not incompleteness.
  const evaluation = await module.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.status, "complete");
  assert.ok(evaluation.summary.includes("known stock shortage"));
  assert.ok(
    evaluation.findings.some((finding) =>
      finding.kind === "economic.stock.known",
    ),
  );

  // An unknown gap (no snapshot for a required reserve) must make the
  // evaluation partial, even though all availability entries are known.
  const unknownGap = createEconomicCognitionModule({
    id: "economics-unknown-gap",
    readState: () => ({
      snapshots: [snapshot],
      stockPolicy: createStockPolicy({
        id: "policy-unknown",
        revision: {
          id: "policy-unknown-r1",
          revision: "v1",
          status: "active",
          targets: [
            {
              id: "target-wood-unknown",
              resource: WOOD,
              reserve: {
                status: "known",
                value: 5,
                unit: "wood",
                source: "reserved",
                evidence: [],
              },
            },
          ],
          evidence: [],
          createdAt: 1,
        },
      }),
    }),
  });
  const unknownResult = await unknownGap.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(unknownResult.status, "partial");
  assert.equal(unknownResult.diagnostics?.completeness, "partial");
  assert.ok(
    unknownResult.findings.some((finding) =>
      finding.kind === "economic.stock.unknown",
    ),
  );
  const unknownContribution = await unknownGap.contributeContext({
    context: { scope: SCOPE },
    topic: "project",
  });
  assert.equal(
    unknownContribution.diagnostics?.completeness,
    "partial",
  );
  assert.ok(
    unknownContribution.findings.some((finding) =>
      finding.kind === "economic.stock.unknown",
    ),
  );
});

test("economic module composes P3–P7 task inputs on demand", async () => {
  const snapshot = {
    id: "stone",
    resource: STONE,
    accessible: {
      status: "known" as const,
      value: 0,
      unit: "stone",
      source: "accessible" as const,
      evidence: [],
    },
    reserved: {
      status: "known" as const,
      value: 0,
      unit: "stone",
      source: "reserved" as const,
      evidence: [],
    },
    committed: {
      status: "known" as const,
      value: 0,
      unit: "stone",
      source: "committed" as const,
      evidence: [],
    },
    evidence: [],
    asOf: 1,
  };
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    at: 1,
    resourceRequirements: [
      {
        id: "r1",
        resource: STONE,
        kind: "material",
        criticality: "required",
        quantity: { value: 90, unit: "stone" },
      },
      {
        id: "r2",
        resource: WOOD,
        kind: "material",
        criticality: "required",
        quantity: { value: 1, unit: "wood" },
      },
    ],
  });
  const module = createEconomicCognitionModule({
    readState: () => ({
      snapshots: [snapshot],
      project,
      candidates: [
        {
          id: "c1",
          label: "option",
          resources: [],
          risks: [],
          benefits: [],
          assumptions: [],
          unknowns: ["wood supply"],
          evidence: [],
        },
        {
          id: "c2",
          label: "complete option",
          resources: [],
          risks: [],
          benefits: [],
          assumptions: [],
          unknowns: [],
          evidence: [],
        },
      ],
      experiences: [
        {
          id: "exp-1",
          kind: "acquisition",
          summary: "bought stone",
          facts: [evidence("purchase")],
          claim: "fact",
          provenance: { kind: "direct_observation", recordedAt: 1 },
          occurredAt: 1,
          scope: { type: "global" },
        },
      ],
      personalCandidates: [
        createPersonalProjectCandidate({
          id: "personal-1",
          title: "Build a boat",
          interest: "exploration",
          rationale: "the lake is unexplored",
          expectedBenefits: ["access"],
          status: "candidate",
          evidence: [evidence("idea")],
          createdAt: 1,
        }),
        {
          id: "personal-2",
          title: "Accepted project",
          interest: "base",
          rationale: "already decided",
          expectedBenefits: [],
          status: "accepted",
          evidence: [],
          createdAt: 1,
          decidedAt: 2,
        },
      ],
      traits: [
        behavioralTrait(),
        createBehavioralTrait({
          id: "trait-unknown",
          revision: {
            id: "trait-unknown-r1",
            revision: "v1",
            name: "uncertain",
            statement: "may check twice",
            status: "candidate",
            supporting: [
              {
                id: "s1",
                kind: "supports",
                observation: "checked at the mine",
                context: "mine",
                evidence: [evidence("mine")],
                at: 1,
              },
              {
                id: "s2",
                kind: "supports",
                observation: "checked at the base",
                context: "base",
                evidence: [evidence("base")],
                at: 2,
              },
            ],
            counter: [
              {
                id: "c1",
                kind: "counters",
                observation: "skipped a check",
                context: "mine",
                evidence: [evidence("counter")],
                at: 3,
              },
            ],
            contexts: ["mine", "base"],
            confidence: { kind: "unknown" },
            lastReviewedAt: 3,
            sourceRefs: [],
            evidence: [],
            createdAt: 3,
          },
        }),
        createBehavioralTrait({
          id: "trait-review",
          revision: {
            id: "trait-review-r1",
            revision: "v1",
            name: "cautious",
            statement: "checks twice",
            status: "active",
            supporting: [
              {
                id: "s1",
                kind: "supports",
                observation: "checked at the mine",
                context: "mine",
                evidence: [evidence("mine")],
                at: 1,
              },
              {
                id: "s2",
                kind: "supports",
                observation: "checked at the base",
                context: "base",
                evidence: [evidence("base")],
                at: 2,
              },
            ],
            counter: [
              {
                id: "c1",
                kind: "counters",
                observation: "skipped a check",
                context: "mine",
                evidence: [evidence("counter")],
                at: 3,
              },
            ],
            contexts: ["mine", "base"],
            confidence: { kind: "qualitative", level: "medium" },
            lastReviewedAt: 3,
            sourceRefs: [],
            evidence: [],
            createdAt: 3,
          },
        }),
      ],
    }),
  });
  const contribution = await module.contributeContext({
    context: { scope: SCOPE },
    topic: "project",
  });
  const kinds = contribution.findings.map((finding) => finding.kind);
  assert.ok(kinds.includes("economic.project.short"));
  assert.match(contribution.findings.find((row) => row.kind === "economic.project.short")!.summary, /90 stone required.*0 available.*short 90/);
  assert.ok(kinds.includes("economic.project.unknown"));
  assert.ok(kinds.includes("economic.candidate.unknown"));
  assert.ok(kinds.includes("economic.experience.memory-candidate"));
  assert.ok(kinds.includes("economic.personal-project.decision-needed"));
  assert.ok(kinds.includes("economic.trait.review-needed"));
  const evaluation = await module.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.status, "partial");
  assert.equal(evaluation.domainResults?.kind, "economic");
  if (evaluation.domainResults?.kind === "economic") {
    const value = evaluation.domainResults.value;
    assert.equal(value.opportunityCost?.candidates.length, 2);
    assert.equal(value.memoryCandidates.length, 1);
    assert.equal(value.traitAssessments.length, 3);
    assert.equal(value.projectEconomy?.requirements.length, 2);
  }

  const covered = createEconomicCognitionModule({
    id: "economics-covered",
    readState: () => ({
      snapshots: [snapshot],
      project: createProject({
        id: "project-2",
        title: "Covered",
        scope: { resourceScope: { type: "project", projectId: "project-2" } },
        at: 1,
        resourceRequirements: [
          {
            id: "r0",
            resource: STONE,
            kind: "material",
            criticality: "optional",
            quantity: { value: 0, unit: "stone" },
          },
        ],
      }),
    }),
  });
  const coveredResult = await covered.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-2" },
  });
  assert.equal(coveredResult.status, "complete");
  assert.equal(
    coveredResult.findings.some((finding) =>
      finding.kind.startsWith("economic.project."),
    ),
    false,
  );
  assert.ok(
    coveredResult.findings.every(
      (finding) => finding.confidence?.kind !== "unknown",
    ),
  );
});

test("economic module reports supplied inputs it cannot use", async () => {
  const module = createEconomicCognitionModule({
    id: "economics-unused",
    readState: () => ({
      snapshots: [],
      commitments: [
        {
          id: "commitment-1",
          resource: STONE,
          amount: {
            status: "known",
            value: 5,
            unit: "stone",
            source: "committed",
            evidence: [],
          },
          evidence: [],
        },
      ],
    }),
  });
  const contribution = await module.contributeContext({
    context: { scope: SCOPE },
    topic: "project",
  });
  assert.ok(
    contribution.findings.some((finding) =>
      finding.kind === "economic.input.unused",
    ),
  );

  // Candidate unknowns and unused supplied inputs also make complete false.
  const incomplete = createEconomicCognitionModule({
    id: "economics-incomplete",
    readState: () => ({
      snapshots: [],
      candidates: [
        {
          id: "c1",
          label: "option",
          resources: [],
          risks: [],
          benefits: [],
          assumptions: [],
          unknowns: ["wood supply"],
          evidence: [],
        },
      ],
      commitments: [
        {
          id: "commitment-1",
          resource: STONE,
          amount: {
            status: "known",
            value: 5,
            unit: "stone",
            source: "committed",
            evidence: [],
          },
          evidence: [],
        },
      ],
    }),
  });
  const result = await incomplete.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(result.status, "partial");
  assert.ok(
    result.findings.some(
      (finding) => finding.kind === "economic.candidate.unknown",
    ),
  );
  assert.ok(
    result.findings.some((finding) => finding.kind === "economic.input.unused"),
  );
});

test("environment cognition module reports facility conditions", async () => {
  const module = createEnvironmentCognitionModule({
    readState: () => ({
      facilityId: "facility-1",
      structure: {
        facilityId: "facility-1",
        components: [],
        relations: [],
        unknownComponentKinds: ["drainage"],
        coverage: { status: "partial" },
        evidence: [evidence("structure")],
        asOf: 1,
      },
      production: {
        facilityId: "facility-1",
        status: "blocked",
        availability: [],
        evidence: [evidence("production")],
        reasons: ["input unavailable"],
      },
      history: {
        facilityId: "facility-1",
        events: [
          {
            id: "e1",
            facilityId: "facility-1",
            kind: "identity",
            at: 1,
            summary: "recognized",
            evidence: [],
            references: [],
          },
        ],
      },
      operational: {
        facilityId: "facility-1",
        status: "blocked",
        observedAt: 2,
        evidence: [evidence("blocked-channel")],
        reasons: ["irrigation channel blocked"],
      },
      maintenance: {
        facilityId: "facility-1",
        status: "inspection-required",
        signals: [],
        historyRefs: [],
        evidence: [evidence("repair")],
        reasons: ["repair evidence exists but recovery is not verified"],
      },
      diagnosis: {
        facilityId: "facility-1",
        symptom: "no harvest",
        status: "hypothesis",
        candidates: [
          {
            id: "water",
            cause: "channel blocked",
            status: "hypothesis",
            confidence: { kind: "unknown" },
            supporting: [evidence("blocked-channel")],
            counter: [],
            requiredObservations: ["inspect channel"],
          },
          {
            id: "soil",
            cause: "soil damaged",
            status: "hypothesis",
            confidence: { kind: "unknown" },
            supporting: [],
            counter: [],
            requiredObservations: ["sample soil"],
          },
        ],
        evidence: [evidence("symptom")],
        diagnosedAt: 2,
      },
      improvements: [
        {
          id: "improve-1",
          kind: "reliability",
          description: "add a second channel",
          references: [],
          evidence: [evidence("fault")],
          status: "suggested",
        },
      ],
    }),
  });
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(module);
  await registry.initialize("environment");
  registry.activate("environment");

  const contribution = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "facility",
  });
  assert.equal(contribution.diagnostics.completeness, "partial");
  assert.ok(
    contribution.findings.some((finding) =>
      finding.kind === "facility.improvement.suggested",
    ),
  );
  assert.ok(
    contribution.findings.some((finding) =>
      finding.kind === "facility.structure.incomplete",
    ),
  );
  assert.ok(
    contribution.findings.some((finding) =>
      finding.kind === "facility.production.blocked",
    ),
  );
  assert.ok(contribution.summary.includes("history event"));
  const evaluation = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.status, "partial");
  const environmentResults = evaluation.domainResults?.[0]?.result;
  assert.equal(environmentResults?.kind, "environment");
  if (environmentResults?.kind === "environment") {
    const value = environmentResults.value;
    assert.equal(value.production?.status, "blocked");
    assert.equal(value.structure?.coverage?.status, "partial");
    assert.equal(value.history?.events.length, 1);
  }
  assert.ok(
    evaluation.findings.some((finding) =>
      finding.kind.startsWith("facility.operational."),
    ),
  );
  assert.equal(Object.hasOwn(module, "repair"), false);
});

test("environment module distinguishes complete, unknown and empty facility state", async () => {
  const complete = createEnvironmentCognitionModule({
    readState: () => ({
      facilityId: "facility-1",
      structure: {
        facilityId: "facility-1",
        components: [],
        relations: [],
        unknownComponentKinds: [],
        coverage: { status: "complete" },
        evidence: [],
        asOf: 1,
      },
      production: {
        facilityId: "facility-1",
        status: "productive",
        availability: [],
        evidence: [],
        reasons: [],
      },
      operational: {
        facilityId: "facility-1",
        status: "operational",
        observedAt: 2,
        evidence: [evidence("inspection")],
        reasons: [],
      },
      maintenance: {
        facilityId: "facility-1",
        status: "ok",
        signals: [],
        historyRefs: [],
        evidence: [],
        reasons: [],
      },
      diagnosis: {
        facilityId: "facility-1",
        symptom: "minor noise",
        status: "hypothesis",
        candidates: [],
        evidence: [],
        diagnosedAt: 1,
      },
      improvements: [
        {
          id: "improve-1",
          kind: "reliability",
          description: "add a guard",
          references: [],
          evidence: [],
          status: "suggested",
        },
      ],
    }),
  });
  const unknown = createEnvironmentCognitionModule({
    id: "environment-unknown",
    readState: () => ({ facilityId: "facility-1" }),
  });
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(complete);
  registry.register(unknown);
  await registry.initialize("environment");
  await registry.initialize("environment-unknown");
  registry.activate("environment");
  registry.activate("environment-unknown");

  const good = await complete.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(good.status, "complete");
  // Optional diagnosis/improvement findings are known information, not
  // unknown, so they can coexist with a complete evaluation.
  assert.ok(
    good.findings.every((finding) => finding.confidence?.kind !== "unknown"),
  );
  const unknownResult = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
    moduleIds: ["environment-unknown"],
  });
  assert.equal(unknownResult.status, "unknown");

  const contribution = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "facility",
    moduleIds: ["environment"],
  });
  assert.equal(contribution.diagnostics.completeness, "complete");

  const maintenanceOnly = createEnvironmentCognitionModule({
    id: "environment-maintenance",
    readState: () => ({
      facilityId: "facility-1",
      maintenance: {
        facilityId: "facility-1",
        status: "ok",
        signals: [],
        historyRefs: [],
        evidence: [],
        reasons: [],
      },
    }),
  });
  const maintenanceResult = await maintenanceOnly.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(maintenanceResult.status, "unknown");
  const partialContribution = await maintenanceOnly.contributeContext({
    context: { scope: SCOPE },
    topic: "facility",
  });
  assert.equal(partialContribution.diagnostics?.completeness, "partial");

  const operationalOnly = createEnvironmentCognitionModule({
    id: "environment-operational",
    readState: () => ({
      facilityId: "facility-1",
      operational: {
        facilityId: "facility-1",
        status: "operational",
        observedAt: 1,
        evidence: [],
        reasons: [],
      },
      production: {
        facilityId: "facility-1",
        status: "idle",
        availability: [],
        evidence: [],
        reasons: [],
      },
    }),
  });
  const operationalResult = await operationalOnly.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(operationalResult.status, "complete");

  const diagnosedOnly = createEnvironmentCognitionModule({
    id: "environment-diagnosis",
    readState: () => ({
      facilityId: "facility-1",
      operational: {
        facilityId: "facility-1",
        status: "degraded",
        observedAt: 1,
        evidence: [],
        reasons: ["throughput dropped"],
      },
      diagnosis: {
        facilityId: "facility-1",
        symptom: "throughput dropped",
        status: "hypothesis",
        candidates: [],
        evidence: [],
        diagnosedAt: 1,
      },
    }),
  });
  const diagnosed = await diagnosedOnly.contributeContext({
    context: { scope: SCOPE },
    topic: "facility",
  });
  assert.ok(diagnosed.summary.includes("diagnosis candidates"));
  assert.equal(diagnosed.diagnostics?.completeness, "partial");

  const structureVariants = createEnvironmentCognitionModule({
    id: "environment-structure",
    readState: () => ({
      facilityId: "facility-1",
      operational: {
        facilityId: "facility-1",
        status: "operational",
        observedAt: 1,
        evidence: [],
        reasons: [],
      },
      structure: {
        facilityId: "facility-1",
        components: [],
        relations: [],
        unknownComponentKinds: ["drainage"],
        coverage: { status: "partial" },
        evidence: [],
        asOf: 1,
      },
    }),
  });
  const partialStructure = await structureVariants.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(partialStructure.status, "partial");

  const unknownKinds = createEnvironmentCognitionModule({
    id: "environment-unknown-kinds",
    readState: () => ({
      facilityId: "facility-1",
      operational: {
        facilityId: "facility-1",
        status: "operational",
        observedAt: 1,
        evidence: [],
        reasons: [],
      },
      structure: {
        facilityId: "facility-1",
        components: [],
        relations: [],
        unknownComponentKinds: ["drainage"],
        coverage: { status: "complete" },
        evidence: [],
        asOf: 1,
      },
    }),
  });
  const unknownKindsResult = await unknownKinds.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(unknownKindsResult.status, "partial");
});

test("domain modules report unavailable state instead of inventing normal", async () => {
  const economics = createEconomicCognitionModule({
    readState: () => undefined,
  });
  const environment = createEnvironmentCognitionModule({
    readState: () => undefined,
  });
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(economics);
  registry.register(environment);
  await registry.initialize("economics");
  await registry.initialize("environment");
  registry.activate("economics");
  registry.activate("environment");

  const evaluation = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.status, "unknown");
  assert.equal(evaluation.modules.length, 2);
  // Neither module produced findings that could be mistaken for normal state.
  assert.equal(evaluation.findings.length, 0);
  const contribution = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "facility",
  });
  assert.equal(contribution.diagnostics.completeness, "partial");
  const economicsContribution = await economics.contributeContext({
    context: { scope: SCOPE },
    topic: "supplies",
  });
  assert.equal(
    economicsContribution.summary,
    "economic state is unavailable",
  );
  const environmentContribution = await environment.contributeContext({
    context: { scope: SCOPE },
    topic: "facility",
  });
  assert.equal(
    environmentContribution.summary,
    "facility state is unavailable",
  );
});

test("domainResults envelope rejects malformed payloads", () => {
  expectInvalid(
    () => parseCognitiveDomainResults({ kind: "other", value: {} }),
    "domainResults.kind",
    "unsupported payload kind",
  );
  expectInvalid(
    () =>
      parseCognitiveDomainResults({
        kind: "economic",
        value: {},
        unexpected: true,
      }),
    "domainResults.unexpected",
    "unknown envelope field",
  );
  expectInvalid(
    () => parseCognitiveDomainResults({ kind: "economic", value: null }),
    "domainResults.value",
    "non-object payload",
  );
  expectInvalid(
    () =>
      parseCognitiveDomainResults({
        kind: "economic",
        value: {},
        truncated: true,
      }),
    "domainResults.omittedEntries",
    "truncated without omitted count",
  );
  expectInvalid(
    () =>
      parseCognitiveDomainResults({
        kind: "economic",
        value: {},
        omittedEntries: 1,
      }),
    "domainResults.truncated",
    "omitted count without truncated flag",
  );
});

test("aggregate keeps module provenance and invocation order", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createEconomicCognitionModule({
      id: "econ-a",
      readState: () => ({ snapshots: [] }),
    }),
  );
  registry.register(
    createEconomicCognitionModule({
      id: "econ-b",
      readState: () => ({ snapshots: [] }),
    }),
  );
  await registry.initialize("econ-a");
  await registry.initialize("econ-b");
  registry.activate("econ-a");
  registry.activate("econ-b");
  const evaluation = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.deepEqual(
    evaluation.domainResults?.map((entry) => entry.moduleId),
    ["econ-a", "econ-b"],
  );
  assert.ok(
    evaluation.domainResults?.every((entry) => entry.result.kind === "economic"),
  );
});

test("domainResults are structurally truncated under budget without losing findings", async () => {
  const experience = (id: string) => ({
    id,
    kind: "acquisition" as const,
    summary: `experience ${id}`,
    facts: [evidence(id)],
    claim: "fact" as const,
    provenance: { kind: "direct_observation" as const, recordedAt: 1 },
    occurredAt: 1,
    scope: { type: "global" as const },
  });
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: {
      maxDepth: 4,
      maxCandidates: 8,
      maxTasks: 256,
      maxAnalysisMs: 1_000,
      maxDomainResults: 1,
    },
  });
  registry.register(
    createEconomicCognitionModule({
      id: "economics-budget",
      readState: () => ({
        snapshots: [],
        experiences: [experience("e1"), experience("e2"), experience("e3")],
      }),
    }),
  );
  await registry.initialize("economics-budget");
  registry.activate("economics-budget");
  const evaluation = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.diagnostics.truncated, true);
  assert.equal(evaluation.diagnostics.completeness, "partial");
  assert.equal(evaluation.status, "partial");
  const entry = evaluation.domainResults?.[0];
  assert.equal(entry?.moduleId, "economics-budget");
  assert.equal(
    evaluation.modules[0]?.result?.domainResults,
    undefined,
  );
  assert.equal(entry?.result.truncated, true);
  assert.ok((entry?.result.omittedEntries ?? 0) > 0);
  if (entry?.result.kind === "economic") {
    const value = entry.result.value;
    assert.equal(
      value.experiences.length +
        value.memoryCandidates.length +
        value.personalProjectCandidates.length +
        value.traitAssessments.length,
      1,
    );
  }
  // Findings are preserved even when the payload is truncated.
  assert.equal(
    evaluation.findings.filter(
      (finding) => finding.kind === "economic.experience.memory-candidate",
    ).length,
    3,
  );
});

test("domainResults byte budget truncates or drops payload safely", async () => {
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: {
      maxDepth: 4,
      maxCandidates: 8,
      maxTasks: 256,
      maxAnalysisMs: 1_000,
      maxResultBytes: 40,
      maxDomainResults: 64,
    },
  });
  registry.register(
    createEconomicCognitionModule({
      id: "economics-bytes",
      readState: () => ({
        snapshots: [],
        experiences: [
          {
            id: "e1",
            kind: "acquisition",
            summary: "a fairly long economic experience summary",
            facts: [evidence("e1")],
            claim: "fact",
            provenance: { kind: "direct_observation", recordedAt: 1 },
            occurredAt: 1,
            scope: { type: "global" },
          },
        ],
      }),
    }),
  );
  await registry.initialize("economics-bytes");
  registry.activate("economics-bytes");
  const evaluation = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.diagnostics.truncated, true);
  assert.equal(evaluation.diagnostics.completeness, "partial");
  assert.equal(evaluation.status, "partial");
  assert.equal(evaluation.domainResults?.[0], undefined);
  assert.equal(
    evaluation.modules[0]?.result?.domainResults,
    undefined,
  );
  assert.ok(
    evaluation.diagnostics.issues.some((issue) =>
      issue.message.includes("cannot be safely truncated"),
    ),
  );
});

test("domainResults byte budget can truncate without dropping the payload", async () => {
  const experiences = Array.from({ length: 8 }, (_, index) => ({
    id: `e${index}`,
    kind: "acquisition" as const,
    summary: `economic experience number ${index} with enough text to matter`,
    facts: [evidence(`e${index}`)],
    claim: "fact" as const,
    provenance: { kind: "direct_observation" as const, recordedAt: 1 },
    occurredAt: 1,
    scope: { type: "global" as const },
  }));
  const build = (maxResultBytes?: number) => {
    const registry = createCognitiveRegistry({
      scope: SCOPE,
      budget: {
        maxDepth: 4,
        maxCandidates: 8,
        maxTasks: 256,
        maxAnalysisMs: 1_000,
        ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
        maxDomainResults: 64,
      },
    });
    registry.register(
      createEconomicCognitionModule({
        id: "economics-bytes-partial",
        readState: () => ({ snapshots: [], experiences }),
      }),
    );
    return registry;
  };
  const uncapped = build();
  await uncapped.initialize("economics-bytes-partial");
  uncapped.activate("economics-bytes-partial");
  const full = await uncapped.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  const fullPayload = full.domainResults?.[0]?.result;
  assert.equal(fullPayload?.truncated, undefined);
  const fullSize = JSON.stringify(fullPayload?.value).length;

  const capped = build(fullSize - 200);
  await capped.initialize("economics-bytes-partial");
  capped.activate("economics-bytes-partial");
  const evaluation = await capped.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(evaluation.status, "partial");
  const entry = evaluation.domainResults?.[0];
  assert.equal(entry?.result.truncated, true);
  assert.equal(
    evaluation.modules[0]?.result?.domainResults,
    undefined,
  );
  if (entry?.result.kind === "economic") {
    const value = entry.result.value;
    assert.ok(
      JSON.stringify(value).length <= fullSize - 200,
      "truncated payload must fit the byte budget",
    );
    const total =
      value.experiences.length +
      value.memoryCandidates.length +
      value.personalProjectCandidates.length +
      value.traitAssessments.length;
    assert.ok(total > 0);
    assert.ok(total < 16);
  }
});

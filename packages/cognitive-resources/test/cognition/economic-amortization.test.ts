import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResourceRef } from "@ludensagent/cognitive-resources/contracts";
import {
  createEconomicCognitionModule,
  type ObservedExpenditureBaseline,
} from "@ludensagent/cognitive-resources/cognition";
import {
  compareEconomicCandidates,
  type AmortizationEntry,
  type EconomicCandidate,
} from "@ludensagent/cognitive-resources/cognition/economics";
import { evidence, expectInvalid, SCOPE } from "../cognition-test-helpers.ts";

function candidate(id: string, costs: Partial<EconomicCandidate> = {}): EconomicCandidate {
  return {
    id, label: id, resources: [], risks: [], benefits: [], assumptions: [], unknowns: [], evidence: [],
    ...costs,
  };
}

function time(value: number, unit = "minutes") {
  return { status: "known" as const, value, unit };
}

const stock = { providerId: "ledger", resourceType: "material", resourceId: "stock" };

function cost(value: number, unit = "count", resource: ResourceRef = stock) {
  return { resource, amount: { status: "known" as const, value, unit, source: "estimated" as const, evidence: [] } };
}

test("time breakevens compare the upfront difference to the saving on each attempt", () => {
  for (const [label, upfront, perAttempt, expectedDifference, expectedAttempts] of [
    ["25 extra minutes, 6 saved per attempt", 30, 2, -6, 5],
    ["24 extra minutes, 6 saved per attempt", 29, 2, -6, 4],
    ["equal upfront with savings", 5, 2, -6, 0],
    ["equal upfront and recurring costs", 5, 8, 0, 0],
    ["lower upfront and recurring costs", 0, 2, -6, 0],
    ["extra upfront with equal recurring cost", 30, 8, 0, "never"],
    ["extra upfront with higher recurring cost", 30, 10, 2, "never"],
    ["lower upfront with higher recurring cost", 0, 10, 2, "never"],
  ] as const) {
    const comparison = compareEconomicCandidates([
      candidate("option", { time: time(upfront), perAttemptTime: time(perAttempt) }),
      candidate("alternative", { time: time(5), perAttemptTime: time(8) }),
    ]);
    assert.deepEqual(comparison.candidates[0]?.perAttemptTime, time(perAttempt), label);
    assert.deepEqual(comparison.opportunityCosts[0]?.alternatives[0]?.amortization, {
      timeBreakevenAttempts: expectedAttempts,
      perAttemptTimeDifference: expectedDifference,
      resourceBreakevens: [],
    }, label);
  }
});

test("resource breakevens compare each recurring resource independently in both directions", () => {
  const otherStock = { ...stock, providerId: "other" };
  const supply = { ...stock, resourceId: "supply" };
  const setup = { ...stock, resourceId: "setup" };
  const comparison = compareEconomicCandidates([
    candidate("upgrade", {
      resources: [cost(25), cost(24, "kg", supply), cost(80, "count", setup)],
      perAttemptResources: [{ ...cost(2), note: "estimate" }, cost(2, "kg", supply)],
    }),
    candidate("current", {
      resources: [cost(0), cost(0, "kg", supply)],
      perAttemptResources: [cost(8, "kg", supply), cost(8), cost(6, "count", otherStock)],
    }),
  ]);
  assert.deepEqual(comparison.candidates[0]?.perAttemptResources, [
    { resource: stock, status: "known", value: 2, unit: "count", note: "estimate", evidence: [] },
    { resource: supply, status: "known", value: 2, unit: "kg", evidence: [] },
  ]);
  assert.deepEqual(comparison.opportunityCosts.map(row => row.alternatives[0]?.amortization), [
    { resourceBreakevens: [
      { resource: stock, unit: "count", perAttemptDifference: -6, breakevenAttempts: 5 },
      { resource: supply, unit: "kg", perAttemptDifference: -6, breakevenAttempts: 4 },
      { resource: otherStock, breakevenAttempts: "unknown" },
    ] },
    { resourceBreakevens: [
      { resource: supply, unit: "kg", perAttemptDifference: 6, breakevenAttempts: "never" },
      { resource: stock, unit: "count", perAttemptDifference: 6, breakevenAttempts: "never" },
      { resource: otherStock, breakevenAttempts: "unknown" },
    ] },
  ]);
  assert.doesNotMatch(JSON.stringify(comparison), /"[^"]*(?:rank|score|winner|best|prefer|select|recommend)[^"]*":/i);
});

test("missing or incompatible quantities preserve independently known per-attempt differences", () => {
  const option = candidate("option", {
    time: time(25), perAttemptTime: time(2), resources: [cost(25)], perAttemptResources: [cost(2)],
  });
  const alternative = candidate("alternative", {
    time: time(0), perAttemptTime: time(8), resources: [cost(0)], perAttemptResources: [cost(8)],
  });
  const unknownTime = { status: "unknown" } as const;
  const unknownCost = { resource: stock, amount: { status: "unknown", reason: "unmeasured", evidence: [] } } as const;
  const recurringOnly: AmortizationEntry = {
    timeBreakevenAttempts: "unknown", perAttemptTimeDifference: -6,
    resourceBreakevens: [{ resource: stock, perAttemptDifference: -6, unit: "count", breakevenAttempts: "unknown" }],
  };
  const unknown: AmortizationEntry = {
    timeBreakevenAttempts: "unknown", resourceBreakevens: [{ resource: stock, breakevenAttempts: "unknown" }],
  };
  const cases: [string, Partial<EconomicCandidate>, Partial<EconomicCandidate>, AmortizationEntry][] = [
    ["upfront quantity omitted", {}, { time: undefined, resources: [{ resource: stock }] }, recurringOnly],
    ["both upfront resources omitted", { resources: [], time: undefined }, { resources: [], time: undefined }, recurringOnly],
    ["explicit unknown upfront", { resources: [unknownCost], time: unknownTime }, {}, recurringOnly],
    ["upfront units differ between candidates", { time: time(25, "s"), resources: [cost(25, "kg")] }, {}, recurringOnly],
    ["upfront and recurring units differ", { time: time(25, "s"), resources: [cost(25, "kg")] },
      { time: time(0, "s"), resources: [cost(0, "kg")] }, recurringOnly],
    ["recurring costs omitted by one candidate", { perAttemptTime: undefined, perAttemptResources: undefined }, {}, unknown],
    ["recurring amount omitted", {}, { perAttemptTime: unknownTime, perAttemptResources: [{ resource: stock }] }, unknown],
    ["explicit unknown recurring", { perAttemptTime: unknownTime, perAttemptResources: [unknownCost] }, {}, unknown],
    ["recurring units differ", { perAttemptTime: time(2, "s"), perAttemptResources: [cost(2, "kg")] }, {}, unknown],
    ["known time is independent of an unknown resource", {}, { perAttemptResources: [] }, {
      timeBreakevenAttempts: 5, perAttemptTimeDifference: -6,
      resourceBreakevens: [{ resource: stock, breakevenAttempts: "unknown" }],
    }],
  ];
  for (const [label, left, right, expected] of cases) {
    const result = compareEconomicCandidates([{ ...option, ...left }, { ...alternative, ...right }]);
    assert.deepEqual(result.opportunityCosts[0]?.alternatives[0]?.amortization, expected, label);
  }
});

test("legacy comparisons omit amortization and an explicitly empty recurring list stays empty", async () => {
  const inputs = [candidate("option", { time: time(0) }), candidate("alternative")];
  const legacy = compareEconomicCandidates(inputs);
  for (const row of legacy.candidates) {
    assert.ok(!Object.hasOwn(row, "perAttemptTime") && !Object.hasOwn(row, "perAttemptResources"), row.candidateId);
  }
  for (const row of legacy.opportunityCosts) {
    assert.ok(!Object.hasOwn(row.alternatives[0]!, "amortization"), row.candidateId);
  }
  const candidates = [inputs[0]!, { ...inputs[1]!, perAttemptResources: [] }];
  const declared = compareEconomicCandidates(candidates);
  assert.deepEqual(declared.candidates[1]?.perAttemptResources, []);
  for (const row of declared.opportunityCosts) {
    assert.deepEqual(row.alternatives[0]?.amortization, { resourceBreakevens: [] }, row.candidateId);
  }
  const module = createEconomicCognitionModule({ readState: () => ({ snapshots: [], candidates }) });
  const context = await module.contributeContext({ context: { scope: SCOPE }, topic: "compare" });
  assert.ok(context.findings.every(row => !row.summary.includes("breakeven")));
});

test("an unknown recurring amount retains its declared unit and evidence in the breakdown", () => {
  const observation = evidence("scale-unavailable");
  const unknownCost = {
    resource: stock, note: "weighed per attempt",
    amount: { status: "unknown" as const, unit: "kg", reason: "unweighed", evidence: [observation] },
  };
  const item = compareEconomicCandidates([candidate("option", { perAttemptResources: [unknownCost] })]).candidates[0]!;
  assert.deepEqual(item.perAttemptResources, [{
    resource: stock, status: "unknown", unit: "kg", reason: "unweighed",
    note: "weighed per attempt", evidence: [observation],
  }]);
});

test("recurring declarations reject invalid values at the same field boundaries as upfront costs", () => {
  const unsupportedCost = { ...cost(1), rank: 1 };
  for (const [label, costs, field] of [
    ["duplicate resource", { perAttemptResources: [cost(2), cost(3)] }, "perAttemptResources[1].resource"],
    ["overlong list", { perAttemptResources: Array(257).fill(cost(1)) }, "perAttemptResources"],
    ["invalid cost", { perAttemptResources: [cost(-1)] }, "perAttemptResources[0].amount.value"],
    ["unknown cost field", { perAttemptResources: [unsupportedCost] }, "perAttemptResources[0].rank"],
    ["infinite time", { perAttemptTime: time(Infinity) }, "perAttemptTime.value"],
    ["unknown time with value", { perAttemptTime: { status: "unknown", value: 0 } }, "perAttemptTime.value"],
  ] as const) {
    expectInvalid(() => compareEconomicCandidates([{ ...candidate("option"), ...costs }]), `candidates[0].${field}`, label);
  }
});

test("context reports observed expenditure and evaluation exposes the supplied ledger facts", async () => {
  const base: ObservedExpenditureBaseline = {
    projectWorkspaceId: "workspace-1", closedStagesWithoutMilestone: 3,
    totalOnlineMs: 80_000, reworkAndUpkeepOnlineMs: 30_000, totalMovementOnlineMs: 20_000,
    totalKnownCommuteM: 125, detourCount: 2, setbackCount: 1, topLosses: [],
  };
  const detailed: ObservedExpenditureBaseline = {
    ...base, targetMilestoneId: "milestone-1", approachId: "approach-1", expectedStages: 4,
    topLosses: [
      { resource: "frame", kind: "durability", totalConsumed: 18, meanPerStage: 6, verifiedStageRunway: 0 },
      { resource: "supply", kind: "count", totalConsumed: 6, meanPerStage: 2 },
    ],
  };
  for (const [label, baseline] of [["detailed", detailed], ["minimal", base], ["absent", undefined]] as const) {
    const module = createEconomicCognitionModule({ readState: () => ({ snapshots: [], observedExpenditureBaseline: baseline }) });
    const context = { scope: SCOPE };
    const contribution = await module.contributeContext({ context, topic: "expenditure" });
    const finding = contribution.findings.find(row => row.kind === "economic.expenditure.baseline");
    const { domainResults } = await module.evaluate({ context, subject: { kind: "project", projectId: "project-1" } });
    assert.ok(domainResults?.kind === "economic", label);
    if (baseline === undefined) {
      assert.equal(finding, undefined, label);
      assert.ok(!Object.hasOwn(domainResults.value, "observedExpenditureBaseline"), label);
      continue;
    }
    assert.deepEqual(domainResults.value.observedExpenditureBaseline, baseline, label);
    assert.ok(finding, label);
    for (const fact of ["workspace-1", "3 closed stages", "80000 ms online", "125 m"]) {
      assert.ok(finding.summary.includes(fact), `${label}: ${fact} in ${finding.summary}`);
    }
    if (baseline === detailed) {
      assert.match(finding.summary, /approach-1/);
      assert.match(finding.summary, /frame.*6.*per stage/);
      assert.match(finding.summary, /runway 0/);
    }
  }
});

test("context shows declared recurring costs and both directional breakevens", async () => {
  const module = createEconomicCognitionModule({ readState: () => ({
    snapshots: [], candidates: [
      candidate("current", { resources: [cost(0)], time: time(0), perAttemptResources: [cost(8)], perAttemptTime: time(8) }),
      candidate("upgrade", { resources: [cost(24)], time: time(25), perAttemptResources: [cost(2)], perAttemptTime: time(2) }),
    ],
  }) });
  const result = await module.contributeContext({ context: { scope: SCOPE }, topic: "compare" });
  const options = result.findings.filter(row => row.kind === "economic.candidate.cost");
  assert.match(options[0]!.summary, /breakeven attempts vs upgrade \(time never, stock never\)/);
  assert.match(options[1]!.summary, /per attempt stock 2 count, per attempt time 2 minutes/);
  assert.match(options[1]!.summary, /breakeven attempts vs current \(time 5, stock 4\)/);
  const difference = result.findings.find(row => row.kind === "economic.opportunity-cost")!.summary;
  assert.match(difference, /current minus upgrade/);
  assert.match(difference, /per attempt stock 6 count/);
  assert.match(difference, /per attempt time 6 minutes/);
});

test("explicitly unknown recurring costs are reported as information gaps", async () => {
  for (const [label, input, gaps, detail] of [
    ["omitted amount", { perAttemptResources: [{ resource: stock, note: "unmeasured" }] }, 1, /per attempt stock unknown \(unmeasured\)/],
    ["declared unit with unknown quantity", { perAttemptResources: [{ resource: stock,
      amount: { status: "unknown", unit: "kg", evidence: [] } }] }, 1, /per attempt stock unknown kg/],
    ["unknown time", { perAttemptTime: { status: "unknown", reason: "no estimate" } }, 1, /per attempt time unknown \(no estimate\)/],
    ["independent upfront and recurring gaps", { resources: [{ resource: stock }], perAttemptResources: [{ resource: stock }],
      time: { status: "unknown" }, perAttemptTime: { status: "unknown" } }, 4, /per attempt time unknown/],
  ] as const) {
    const module = createEconomicCognitionModule({ readState: () => ({
      snapshots: [], candidates: [candidate("option", input), candidate("alternative")],
    }) });
    const context = { scope: SCOPE };
    const contribution = await module.contributeContext({ context, topic: "costs" });
    assert.equal(contribution.diagnostics?.completeness, "partial", label);
    assert.match(contribution.findings[0]!.summary, detail, label);
    const result = await module.evaluate({ context, subject: { kind: "project", projectId: "project-1" } });
    assert.equal(result.status, "partial", label);
    assert.deepEqual(result.findings.filter(row => row.kind === "economic.candidate.unknown").map(row => row.summary),
      [`${gaps} unknown(s) remain for option`], label);
  }
});

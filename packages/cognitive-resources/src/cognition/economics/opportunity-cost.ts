/**
 * P4 Opportunity Cost: itemized cost, risk, time, space and displaced-option
 * comparisons. No candidate is selected or ranked.
 */

import { resourceKey } from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  parseEconomicCandidate,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import type {
  AmortizationEntry,
  CandidateCostBreakdown,
  EconomicCandidate,
  EconomicCandidateComparison,
  EconomicTimeCost,
  OpportunityCostEntry,
  ResourceAmount,
} from "@ludensagent/cognitive-resources/cognition/economics/types";

function resourceBreakdown(
  resources: EconomicCandidate["resources"],
  period: "upfront" | "per-attempt",
): CandidateCostBreakdown["resources"] {
  return resources.map((cost) => {
    const amount = cost.amount;
    if (amount?.status === "known") {
      return {
        resource: cost.resource,
        status: "known" as const,
        value: amount.value,
        unit: amount.unit,
        ...(cost.note === undefined ? {} : { note: cost.note }),
        evidence: amount.evidence,
      };
    }
    return {
      resource: cost.resource,
      status: "unknown" as const,
      reason: amount?.reason ?? "resource quantity is unknown",
      // Upfront breakdowns historically omit the unit for an unknown quantity.
      ...(period === "per-attempt" && amount?.unit !== undefined ? { unit: amount.unit } : {}),
      ...(cost.note === undefined ? {} : { note: cost.note }),
      evidence: amount?.evidence ?? [],
    };
  });
}

type Quantity = EconomicTimeCost | ResourceAmount;

function knownDifference(left: Quantity | undefined, right: Quantity | undefined) {
  if (left?.status === "known" && right?.status === "known" && left.unit === right.unit) {
    return { difference: left.value! - right.value!, unit: left.unit! };
  }
}

function breakevenAttempts(
  upfront: ReturnType<typeof knownDifference>,
  perAttempt: ReturnType<typeof knownDifference>,
) {
  if (!upfront || !perAttempt || upfront.unit !== perAttempt.unit) return "unknown";
  const savedPerAttempt = -perAttempt.difference;
  if (upfront.difference <= 0 && savedPerAttempt >= 0) return 0;
  if (savedPerAttempt <= 0) return "never";
  return Math.ceil(upfront.difference / savedPerAttempt);
}

function resourceDeltas(left: EconomicCandidate["resources"], right: EconomicCandidate["resources"]) {
  const leftByKey = new Map(left.map(cost => [resourceKey(cost.resource), cost]));
  const rightByKey = new Map(right.map(cost => [resourceKey(cost.resource), cost]));
  const keys = new Set([...leftByKey.keys(), ...rightByKey.keys()]);
  return new Map(Array.from(keys, key => {
    const a = leftByKey.get(key);
    const b = rightByKey.get(key);
    return [key, { resource: a?.resource ?? b!.resource, delta: knownDifference(a?.amount, b?.amount) }];
  }));
}

function differences(
  left: EconomicCandidate,
  right: EconomicCandidate,
): OpportunityCostEntry {
  const upfrontResources = resourceDeltas(left.resources, right.resources);
  const upfrontTime = knownDifference(left.time, right.time);
  let amortization: AmortizationEntry | undefined;
  const compareTime = left.perAttemptTime !== undefined || right.perAttemptTime !== undefined;
  if (compareTime || left.perAttemptResources !== undefined || right.perAttemptResources !== undefined) {
    const recurringTime = knownDifference(left.perAttemptTime, right.perAttemptTime);
    const recurringResources = resourceDeltas(left.perAttemptResources ?? [], right.perAttemptResources ?? []);
    amortization = {
      ...(compareTime ? { timeBreakevenAttempts: breakevenAttempts(upfrontTime, recurringTime) } : {}),
      ...(recurringTime === undefined ? {} : { perAttemptTimeDifference: recurringTime.difference }),
      resourceBreakevens: Array.from(recurringResources, ([key, { resource, delta }]) => ({
        resource,
        ...(delta === undefined ? {} : { perAttemptDifference: delta.difference, unit: delta.unit }),
        breakevenAttempts: breakevenAttempts(upfrontResources.get(key)?.delta, delta),
      })),
    };
  }
  const leftRisks = new Set(left.risks);
  const rightRisks = new Set(right.risks);
  const riskDifferences = [
    ...[...leftRisks].filter((risk) => !rightRisks.has(risk)),
    ...[...rightRisks].filter((risk) => !leftRisks.has(risk)),
  ].sort();
  return {
    alternativeId: right.id,
    resourceDifferences: Array.from(upfrontResources.values(), ({ resource, delta }) => delta
      ? { resource, status: "known", ...delta }
      : { resource, status: "unknown", reason: "one or both quantities are unknown or use different units" }),
    ...(upfrontTime === undefined ? {} : { timeDifference: upfrontTime.difference }),
    riskDifferences,
    ...(amortization === undefined ? {} : { amortization }),
  };
}

export function compareEconomicCandidates(
  input: readonly EconomicCandidate[],
): EconomicCandidateComparison {
  const candidates = input.map((candidate, index) =>
    parseEconomicCandidate(candidate, `candidates[${index}]`),
  );
  return {
    candidates: candidates.map((candidate) => ({
      candidateId: candidate.id,
      label: candidate.label,
      resources: resourceBreakdown(candidate.resources, "upfront"),
      ...(candidate.time === undefined ? {} : { time: candidate.time }),
      ...(candidate.perAttemptResources === undefined
        ? {}
        : { perAttemptResources: resourceBreakdown(candidate.perAttemptResources, "per-attempt") }),
      ...(candidate.perAttemptTime === undefined ? {} : { perAttemptTime: candidate.perAttemptTime }),
      risks: candidate.risks,
      ...(candidate.space === undefined ? {} : { space: candidate.space }),
      ...(candidate.durability === undefined
        ? {}
        : { durability: candidate.durability }),
      ...(candidate.displaces === undefined
        ? {}
        : { displaces: candidate.displaces }),
      benefits: candidate.benefits,
      assumptions: candidate.assumptions,
      unknowns: candidate.unknowns,
    })),
    opportunityCosts: candidates.map((candidate) => ({
      candidateId: candidate.id,
      alternatives: candidates
        .filter((other) => other.id !== candidate.id)
        .map((other) => differences(candidate, other)),
    })),
  };
}

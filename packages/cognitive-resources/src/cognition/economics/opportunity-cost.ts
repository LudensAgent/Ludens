/**
 * P4 Opportunity Cost: itemized cost, risk, time, space and displaced-option
 * comparisons. No candidate is selected or ranked.
 */

import { resourceKey } from "@ludens/cognitive-resources/cognition/record-validation";
import {
  parseEconomicCandidate,
} from "@ludens/cognitive-resources/cognition/economics/validation";
import type {
  CandidateCostBreakdown,
  EconomicCandidate,
  EconomicCandidateComparison,
  OpportunityCostEntry,
} from "@ludens/cognitive-resources/cognition/economics/types";

function resourceBreakdown(
  resources: EconomicCandidate["resources"],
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
      ...(cost.note === undefined ? {} : { note: cost.note }),
      evidence: amount?.evidence ?? [],
    };
  });
}

function differences(
  left: EconomicCandidate,
  right: EconomicCandidate,
): OpportunityCostEntry {
  const rightByKey = new Map(
    right.resources.map((cost) => [resourceKey(cost.resource), cost]),
  );
  const leftByKey = new Map(
    left.resources.map((cost) => [resourceKey(cost.resource), cost]),
  );
  const keys = new Set([...leftByKey.keys(), ...rightByKey.keys()]);
  const resourceDifferences = [...keys].map((key) => {
    const a = leftByKey.get(key)?.amount;
    const b = rightByKey.get(key)?.amount;
    const resource = leftByKey.get(key)?.resource ?? rightByKey.get(key)!.resource;
    if (a?.status === "known" && b?.status === "known" && a.unit === b.unit) {
      return {
        resource,
        status: "known" as const,
        difference: a.value - b.value,
        unit: a.unit,
      };
    }
    return {
      resource,
      status: "unknown" as const,
      reason: "one or both quantities are unknown or use different units",
    };
  });
  const timeDifference =
    left.time?.status === "known" &&
    right.time?.status === "known" &&
    left.time.unit === right.time.unit
      ? left.time.value! - right.time.value!
      : undefined;
  const leftRisks = new Set(left.risks);
  const rightRisks = new Set(right.risks);
  const riskDifferences = [
    ...[...leftRisks].filter((risk) => !rightRisks.has(risk)),
    ...[...rightRisks].filter((risk) => !leftRisks.has(risk)),
  ].sort();
  return {
    alternativeId: right.id,
    resourceDifferences,
    ...(timeDifference === undefined ? {} : { timeDifference }),
    riskDifferences,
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
      resources: resourceBreakdown(candidate.resources),
      ...(candidate.time === undefined ? {} : { time: candidate.time }),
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

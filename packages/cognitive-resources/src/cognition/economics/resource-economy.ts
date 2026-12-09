/**
 * P1 Resource Economy: observed/accessible/reserved/committed/estimated
 * availability and evidence-only valuation factors.
 */

import type {
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import { resourceKey } from "@ludensagent/cognitive-resources/cognition/record-validation";
import { invalid } from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  parseResourceAssetSnapshot,
  parseResourceCostFactor,
  parseResourceUseFact,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import type {
  ResourceAmount,
  ResourceAssetSnapshot,
  ResourceAvailability,
  ResourceCostFactor,
  ResourceEconomyAssessment,
  ResourceUseFact,
  ResourceValuationEntry,
} from "@ludensagent/cognitive-resources/cognition/economics/types";

export interface ResourceEconomyInput {
  readonly snapshots: readonly ResourceAssetSnapshot[];
  readonly uses?: readonly ResourceUseFact[];
  readonly costFactors?: readonly ResourceCostFactor[];
  /** Optional trusted current time for staleness checks. */
  readonly now?: number;
  readonly staleAfterMs?: number;
}

function evidenceOf(amount: ResourceAmount | undefined): readonly EvidenceRef[] {
  return amount?.evidence ?? [];
}

export function availableOf(
  snapshot: ResourceAssetSnapshot,
  stale = false,
): ResourceAvailability {
  const evidence = [
    ...snapshot.evidence,
    ...evidenceOf(snapshot.observed),
    ...evidenceOf(snapshot.accessible),
    ...evidenceOf(snapshot.reserved),
    ...evidenceOf(snapshot.committed),
    ...evidenceOf(snapshot.estimated),
  ];
  const accessible = snapshot.accessible;
  const reserved = snapshot.reserved;
  const committed = snapshot.committed;
  if (accessible?.status !== "known") {
    return {
      resource: snapshot.resource,
      status: "unknown",
      asOf: snapshot.asOf,
      ...(stale ? { stale: true } : {}),
      reasons: [
        ...(stale ? ["snapshot is stale"] : []),
        snapshot.unknownReason ?? "accessible quantity is unknown",
      ],
      evidence,
    };
  }
  if (reserved?.status !== "known" || committed?.status !== "known") {
    return {
      resource: snapshot.resource,
      status: "unknown",
      asOf: snapshot.asOf,
      ...(stale ? { stale: true } : {}),
      reasons: [
        ...(stale ? ["snapshot is stale"] : []),
        reserved?.status !== "known"
          ? "reserved quantity is unknown"
          : "committed quantity is unknown",
      ],
      evidence,
    };
  }
  if (reserved.unit !== accessible.unit || committed.unit !== accessible.unit) {
    return {
      resource: snapshot.resource,
      status: "unknown",
      asOf: snapshot.asOf,
      ...(stale ? { stale: true } : {}),
      reasons: [
        ...(stale ? ["snapshot is stale"] : []),
        "accessible/reserved/committed units conflict",
      ],
      evidence,
    };
  }
  const available = accessible.value - reserved.value - committed.value;
  return {
    resource: snapshot.resource,
    status: "known",
    available,
    unit: accessible.unit,
    overCommitted: available < 0,
    asOf: snapshot.asOf,
    ...(stale ? { stale: true } : {}),
    reasons: stale ? ["snapshot is stale"] : [],
    evidence,
  };
}

function valuationOf(
  resource: ResourceRef,
  factors: readonly ResourceCostFactor[],
  uses: readonly ResourceUseFact[],
): ResourceValuationEntry {
  const knownFactorIds: string[] = [];
  const unknownFactorIds: string[] = [];
  for (const factor of factors) {
    if (factor.amount?.status === "known") {
      knownFactorIds.push(factor.id);
    } else {
      unknownFactorIds.push(factor.id);
    }
  }
  const evidence = [
    ...factors.flatMap((factor) => factor.evidence),
    ...uses.flatMap((use) => use.evidence),
  ];
  return {
    resource,
    factors,
    knownFactorIds,
    unknownFactorIds,
    evidence,
  };
}

export function analyzeResourceEconomy(
  input: ResourceEconomyInput,
): ResourceEconomyAssessment {
  if ((input.now === undefined) !== (input.staleAfterMs === undefined)) {
    throw invalid("now/staleAfterMs", "must be provided together");
  }
  if (
    input.now !== undefined &&
    input.staleAfterMs !== undefined &&
    (!Number.isFinite(input.now) ||
      !Number.isFinite(input.staleAfterMs) ||
      input.now < 0 ||
      input.staleAfterMs < 0)
  ) {
    throw invalid("now/staleAfterMs", "must be finite and non-negative");
  }
  const snapshots = input.snapshots.map((snapshot, index) =>
    parseResourceAssetSnapshot(snapshot, `snapshots[${index}]`),
  );
  const snapshotIds = new Set<string>();
  const snapshotResources = new Set<string>();
  snapshots.forEach((snapshot, index) => {
    if (snapshotIds.has(snapshot.id)) {
      throw invalid(`snapshots[${index}].id`, "must be unique");
    }
    snapshotIds.add(snapshot.id);
    const key = resourceKey(snapshot.resource);
    if (snapshotResources.has(key)) {
      throw invalid(
        `snapshots[${index}].resource`,
        "must not repeat another resource snapshot",
      );
    }
    snapshotResources.add(key);
  });
  const uses = (input.uses ?? []).map((use, index) =>
    parseResourceUseFact(use, `uses[${index}]`),
  );
  const costFactors = (input.costFactors ?? []).map((factor, index) =>
    parseResourceCostFactor(factor, `costFactors[${index}]`),
  );
  const availability = snapshots.map((snapshot) =>
    availableOf(
      snapshot,
      input.now !== undefined &&
        input.staleAfterMs !== undefined &&
        input.now - snapshot.asOf > input.staleAfterMs,
    ),
  );
  const unknownResourceIds = availability
    .filter((entry) => entry.status === "unknown")
    .map((entry) => entry.resource.resourceId);
  const factorsByResource = new Map<string, ResourceCostFactor[]>();
  for (const factor of costFactors) {
    const key = resourceKey(factor.resource);
    const entries = factorsByResource.get(key) ?? [];
    entries.push(factor);
    factorsByResource.set(key, entries);
  }
  const usesByResource = new Map<string, ResourceUseFact[]>();
  for (const use of uses) {
    const key = resourceKey(use.resource);
    const entries = usesByResource.get(key) ?? [];
    entries.push(use);
    usesByResource.set(key, entries);
  }
  const resources = new Map<string, ResourceRef>();
  for (const snapshot of snapshots) {
    resources.set(resourceKey(snapshot.resource), snapshot.resource);
  }
  for (const key of factorsByResource.keys()) {
    const factor = factorsByResource.get(key)![0]!;
    resources.set(key, factor.resource);
  }
  return {
    availability,
    unknownResourceIds,
    valuations: [...resources.entries()].map(([key, resource]) =>
      valuationOf(
        resource,
        factorsByResource.get(key) ?? [],
        usesByResource.get(key) ?? [],
      ),
    ),
    uses,
    snapshots,
    evidence: snapshots.flatMap((snapshot) => snapshot.evidence),
  };
}


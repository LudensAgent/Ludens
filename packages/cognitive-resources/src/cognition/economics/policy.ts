/**
 * P2 Stock Policy: Agent-confirmed reserve intent and gaps.
 *
 * A policy is explicit, revisioned data. Gaps may produce a reminder; they never
 * trigger acquisition, consumption or allocation.
 */

import { resourceKey } from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  appendRevisionDocument,
  currentRevisionDocument,
} from "@ludensagent/cognitive-resources/cognition/revision-chain";
import { availableOf } from "@ludensagent/cognitive-resources/cognition/economics/resource-economy";
import { invalid } from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  parseResourceAssetSnapshot,
  parseStockPolicy,
  parseStockPolicyRevision,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import type {
  ResourceAssetSnapshot,
  StockGap,
  StockGapAssessment,
  StockPolicy,
  StockPolicyRevision,
  StockTarget,
} from "@ludensagent/cognitive-resources/cognition/economics/types";

export interface CreateStockPolicyInput {
  readonly id: string;
  readonly revision: StockPolicyRevision;
}

export function createStockPolicy(
  input: CreateStockPolicyInput,
): StockPolicy {
  const revision = parseStockPolicyRevision(input.revision, "revision");
  return parseStockPolicy({
    id: input.id,
    revisions: [{ ...revision, supersedes: undefined }],
    currentRevisionId: revision.id,
  });
}

export function reviseStockPolicy(
  policy: StockPolicy,
  revision: StockPolicyRevision,
  options: { readonly expectedCurrentRevisionId: string },
): StockPolicy {
  const current = parseStockPolicy(policy);
  const parsedRevision = parseStockPolicyRevision(revision, "revision");
  return appendRevisionDocument(
    current,
    parsedRevision,
    options.expectedCurrentRevisionId,
    (value: unknown) => parseStockPolicy(value),
  );
}

export function currentStockPolicyRevision(
  policy: StockPolicy,
): StockPolicyRevision {
  return currentRevisionDocument(parseStockPolicy(policy));
}

function gapFor(
  target: StockTarget,
  snapshot: ResourceAssetSnapshot | undefined,
): StockGap {
  const evidence = [
    ...target.reserve.evidence,
    ...(target.protected === undefined ? [] : target.protected.evidence),
    ...(snapshot?.evidence ?? []),
  ];
  if (target.reserve.status !== "known") {
    return {
      targetId: target.id,
      resource: target.resource,
      status: "unknown",
      reason: "reserve target is unknown",
      evidence,
    };
  }
  if (snapshot === undefined) {
    return {
      targetId: target.id,
      resource: target.resource,
      status: "unknown",
      reason: "no resource snapshot",
      evidence,
    };
  }
  const availability = availableOf(snapshot);
  if (availability.status !== "known") {
    return {
      targetId: target.id,
      resource: target.resource,
      status: "unknown",
      reason: availability.reasons.join("; ") || "available quantity is unknown",
      evidence,
    };
  }
  if (availability.unit !== target.reserve.unit) {
    return {
      targetId: target.id,
      resource: target.resource,
      status: "unknown",
      reason: "reserve and snapshot units conflict",
      evidence,
    };
  }
  const available = availability.available!;
  const gap = target.reserve.value - available;
  let protectedGap: number | undefined;
  if (target.protected !== undefined) {
    if (target.protected.status !== "known") {
      return {
        targetId: target.id,
        resource: target.resource,
        status: "unknown",
        reason: "protected reserve is unknown",
        evidence,
      };
    }
    if (target.protected.unit !== target.reserve.unit) {
      return {
        targetId: target.id,
        resource: target.resource,
        status: "unknown",
        reason: "protected reserve unit conflicts",
        evidence,
      };
    }
    protectedGap = target.protected.value - available;
  }
  return {
    targetId: target.id,
    resource: target.resource,
    status: gap <= 0 ? "satisfied" : "known",
    reserve: target.reserve.value,
    available,
    gap,
    ...(protectedGap === undefined ? {} : { protectedGap }),
    unit: target.reserve.unit,
    evidence,
  };
}

export function analyzeStockGap(
  policy: StockPolicy,
  input: readonly ResourceAssetSnapshot[],
): StockGapAssessment {
  const current = currentStockPolicyRevision(policy);
  const snapshots = input.map((snapshot, index) =>
    parseResourceAssetSnapshot(snapshot, `snapshots[${index}]`),
  );
  const byResource = new Map(
    snapshots.map((snapshot) => [
      resourceKey(snapshot.resource),
      snapshot,
    ]),
  );
  const gaps = current.targets.map((target) =>
    gapFor(target, byResource.get(resourceKey(target.resource))),
  );
  return {
    policyStatus: current.status,
    gaps,
    reminder:
      current.status === "active" &&
      gaps.some((gap) => gap.status === "known"),
    evidence: [
      ...current.evidence,
      ...gaps.flatMap((gap) => gap.evidence),
    ],
  };
}

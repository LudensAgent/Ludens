/**
 * P3 Project economy collaboration. Reuses the existing Project and never
 * changes its status; analysis only links requirements, availability, reserve
 * intent and explicit commitments.
 */

import { resourceKey } from "@ludensagent/cognitive-resources/cognition/record-validation";
import { availableOf } from "@ludensagent/cognitive-resources/cognition/economics/resource-economy";
import type { CognitiveProject } from "@ludensagent/cognitive-resources/cognition/projects/types";
import type {
  ProjectCommitment,
  ProjectEconomyAssessment,
  ProjectEconomyEntry,
  ProjectPolicyConflict,
  ResourceAssetSnapshot,
  StockPolicy,
} from "@ludensagent/cognitive-resources/cognition/economics/types";
import {
  analyzeStockGap,
  currentStockPolicyRevision,
} from "@ludensagent/cognitive-resources/cognition/economics/policy";
import {
  parseProjectCommitment,
  parseResourceAssetSnapshot,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";

export interface ProjectEconomyInput {
  readonly project: CognitiveProject;
  readonly snapshots: readonly ResourceAssetSnapshot[];
  readonly commitments?: readonly ProjectCommitment[];
  readonly policy?: StockPolicy;
}

export function analyzeProjectEconomy(
  input: ProjectEconomyInput,
): ProjectEconomyAssessment {
  const snapshotList = input.snapshots.map((snapshot, index) =>
    parseResourceAssetSnapshot(snapshot, `snapshots[${index}]`),
  );
  const commitments = (input.commitments ?? []).map((commitment, index) =>
    parseProjectCommitment(commitment, `commitments[${index}]`),
  );
  const snapshots = new Map(
    snapshotList.map((snapshot) => [
      resourceKey(snapshot.resource),
      snapshot,
    ]),
  );
  const requirements: ProjectEconomyEntry[] = input.project.resourceRequirements.map(
    (requirement) => {
      const snapshot = snapshots.get(resourceKey(requirement.resource));
      const evidence = snapshot?.evidence ?? [];
      if (requirement.quantity === undefined) {
        return {
          requirementId: requirement.id,
          resource: requirement.resource,
          criticality: requirement.criticality,
          status: "unknown",
          reason: "project requirement quantity is unknown",
          evidence,
        };
      }
      const availability = snapshot === undefined
        ? undefined
        : availableOf(snapshot);
      if (availability?.status !== "known") {
        return {
          requirementId: requirement.id,
          resource: requirement.resource,
          criticality: requirement.criticality,
          status: "unknown",
          reason: availability?.reasons.join("; ") ??
            "resource availability is unknown",
          evidence,
        };
      }
      if (availability.unit !== requirement.quantity.unit) {
        return {
          requirementId: requirement.id,
          resource: requirement.resource,
          criticality: requirement.criticality,
          status: "unknown",
          reason: "requirement and availability units conflict",
          evidence,
        };
      }
      const available = availability.available!;
      return {
        requirementId: requirement.id,
        resource: requirement.resource,
        criticality: requirement.criticality,
        status:
          available >= requirement.quantity.value ? "covered" : "short",
        required: requirement.quantity.value,
        available,
        unit: requirement.quantity.unit,
        evidence,
      };
    },
  );

  const conflicts: ProjectPolicyConflict[] = [];
  const policyRevision =
    input.policy === undefined
      ? undefined
      : currentStockPolicyRevision(input.policy);
  if (input.policy !== undefined && policyRevision !== undefined) {
    const gapAssessment = analyzeStockGap(input.policy, snapshotList);
    for (const commitment of commitments) {
      if (commitment.amount.status !== "known") {
        continue;
      }
      const target = gapAssessment.gaps.find(
        (gap) =>
          (gap.status === "known" || gap.status === "satisfied") &&
          resourceKey(gap.resource) === resourceKey(commitment.resource),
      );
      if (target === undefined) {
        continue;
      }
      const snapshot = snapshots.get(resourceKey(commitment.resource));
      if (snapshot === undefined) {
        continue;
      }
      const availability = availableOf(snapshot);
      if (
        availability.status !== "known" ||
        availability.unit !== commitment.amount.unit
      ) {
        continue;
      }
      const available = availability.available!;
      const reserve = policyRevision.targets.find(
        (entry) =>
          entry.id === target.targetId &&
          entry.reserve.status === "known",
      )?.reserve;
      if (
        reserve?.status === "known" &&
        available - commitment.amount.value < reserve.value
      ) {
        conflicts.push({
          resource: commitment.resource,
          commitmentId: commitment.id,
          policyTargetId: target.targetId,
          reason:
            "fulfilling the project commitment would fall below the stock reserve",
          evidence: [
            ...commitment.evidence,
            ...target.evidence,
          ],
        });
      }
    }
  }

  return {
    projectId: input.project.id,
    projectStatus: input.project.status,
    requirements,
    conflicts,
    evidence: [
      ...input.project.evidence,
      ...snapshotList.flatMap((snapshot) => snapshot.evidence),
      ...commitments.flatMap((commitment) => commitment.evidence),
    ],
  };
}

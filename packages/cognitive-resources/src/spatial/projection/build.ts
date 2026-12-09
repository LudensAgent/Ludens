/**
 * Builds a reconstructable SpatialProjection from one analyzed snapshot.
 * The builder does not read facts, revalidate versions or cache anything; the
 * provider owns those steps. It also never promotes a hypothesis to evidence.
 */

import { createHash } from "node:crypto";

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialFrame,
  SpatialScope,
  SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type { SpatialWindowSnapshot } from "@ludensagent/cognitive-resources/spatial/contracts/facts";
import type {
  SpatialInformationNeed,
  SpatialPartialReason,
  SpatialProjection,
  SpatialProjectionRef,
  SpatialView,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type { SpatialAnalysisOutput } from "@ludensagent/cognitive-resources/spatial/analysis/types";

export interface BuildProjectionInput {
  readonly providerId: string;
  readonly scope: SpatialScope;
  readonly snapshot: SpatialWindowSnapshot;
  readonly frame: SpatialFrame;
  readonly analysis: SpatialAnalysisOutput;
  readonly views: readonly SpatialView[];
  readonly algorithmVersion: string;
  readonly requestKey: string;
  readonly clock: () => number;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function informationNeeds(
  analysis: SpatialAnalysisOutput,
): readonly SpatialInformationNeed[] {
  const needs: SpatialInformationNeed[] = [];
  for (const seam of analysis.topology?.unknownSeams ?? []) {
    if (needs.length >= 8) {
      break;
    }
    needs.push({
      id: `need:${seam.id}`,
      question: `Is the region across ${seam.direction} connected?`,
      missingEvidence: `The seam between ${seam.partitionId} and ${seam.neighborPartitionId} is ${seam.reason}.`,
      suggestedObservation: "inspect the transition geometry at the seam",
    });
  }
  for (const unknown of analysis.unknowns) {
    if (unknown.boundary !== "window" || needs.length >= 8) {
      continue;
    }
    needs.push({
      id: `need:${unknown.id}`,
      question: "Does this free region extend beyond the read window?",
      missingEvidence: "The window edge is not a wall and was not observed beyond.",
      suggestedObservation: "read the adjacent window in the same space",
    });
  }
  return needs;
}

export function buildProjection(
  input: BuildProjectionInput,
): SpatialProjection {
  const includedViews: SpatialView[] = [];
  const partialReasons: SpatialPartialReason[] = [
    ...(input.analysis.partialReasons ?? []),
  ];
  if (input.views.includes("geometry") && input.analysis.geometry !== undefined) {
    includedViews.push("geometry");
  }
  if (input.views.includes("topology") && input.analysis.topology !== undefined) {
    includedViews.push("topology");
  }
  if (
    input.views.includes("organization") &&
    input.analysis.organization !== undefined
  ) {
    includedViews.push("organization");
  }
  const supportedViews = new Set(
    input.analysis.supportedViews ??
      [
        ...(input.analysis.geometry === undefined ? [] : ["geometry"]),
        ...(input.analysis.topology === undefined ? [] : ["topology"]),
        ...(input.analysis.organization === undefined
          ? []
          : ["organization"]),
      ],
  );
  if (
    input.views.some((view) => !supportedViews.has(view)) &&
    !partialReasons.includes("capability")
  ) {
    partialReasons.push("capability");
  }
  const completion =
    partialReasons.length === 0 ? input.analysis.completion : "partial";
  const createdAt = input.clock();
  const sourceId =
    input.scope.sourceId ?? input.scope.sourceProviderId;
  const resourceId = `projection:${hashText(
    [
      input.providerId,
      input.scope.worldId,
      input.scope.generation,
      input.scope.spaceId,
      input.scope.sourceEpoch,
      input.snapshot.revision,
      input.algorithmVersion,
      input.requestKey,
    ].join("\u0000"),
  )}`;
  const ref: SpatialProjectionRef = {
    providerId: input.providerId,
    resourceType: "spatial-projection",
    resourceId,
    revision: input.snapshot.revision,
    contentHash: hashText(JSON.stringify(input.analysis)),
  };
  const evidence: EvidenceRef[] = [...input.analysis.evidence];
  const information = informationNeeds(input.analysis);
  return {
    ref,
    scope: input.scope,
    views: includedViews,
    completion,
    ...(partialReasons.length === 0 ? {} : { partialReasons }),
    coverage: input.snapshot.coverage,
    assessment: input.analysis.assessment,
    validity: "valid",
    dependencies: input.analysis.dependencies,
    algorithmVersion: input.algorithmVersion,
    evidence,
    provenance: {
      kind: "structured_extraction",
      recordedAt: createdAt,
      sourceId,
      method: "spatial-analysis/v1",
    },
    freshness:
      input.snapshot.observedAt === undefined
        ? { status: "unknown" }
        : { status: "recent", verifiedAt: input.snapshot.observedAt },
    createdAt,
    ...(input.analysis.geometry === undefined
      ? {}
      : { geometry: input.analysis.geometry }),
    ...(input.analysis.topology === undefined
      ? {}
      : { topology: input.analysis.topology }),
    ...(input.analysis.organization === undefined
      ? {}
      : { organization: input.analysis.organization }),
    ...(information.length === 0 ? {} : { informationNeeds: information }),
  };
}

export function projectionRequestKey(input: {
  scope: SpatialScope;
  target: unknown;
  views: readonly SpatialView[];
  detail: string;
  evidenceUse: string;
  algorithmVersion: string;
  limits: SpatialWorkLimits;
}): string {
  return hashText(
    JSON.stringify({
      worldId: input.scope.worldId,
      generation: input.scope.generation,
      spaceId: input.scope.spaceId,
      representation: input.scope.representation,
      frameRef: input.scope.frameRef,
      sourceProviderId: input.scope.sourceProviderId,
      sourceEpoch: input.scope.sourceEpoch,
      worldKey: input.scope.worldKey,
      gameId: input.scope.gameId,
      sourceId: input.scope.sourceId,
      target: input.target,
      views: input.views,
      detail: input.detail,
      evidenceUse: input.evidenceUse,
      algorithmVersion: input.algorithmVersion,
      limits: input.limits,
    }),
  );
}

/**
 * Deterministic Knowledge-backed interpretation.
 *
 * Matching is closed-world over the existing projection: a prototype can be
 * supported, contradicted or left undetermined by observed structural facts.
 * Missing features become information needs, never invented components.
 * Model calls are zero unless a future explicit model interpreter is wired;
 * this module ships the deterministic path only.
 */

import { createHash } from "node:crypto";

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialDependencyRef,
  SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialAssessment,
  SpatialAssessmentStatus,
  SpatialInformationNeed,
  SpatialInterpretationCandidate,
  SpatialInterpretationView,
  SpatialPartialReason,
  SpatialProjection,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialArchetype,
  SpatialArchetypeApplicability,
  SpatialArchetypeFeature,
} from "@ludensagent/cognitive-resources/spatial/interpretation/types";

export interface InterpretSpatialInput {
  readonly projection: SpatialProjection;
  readonly archetypes: readonly SpatialArchetype[];
  /** Cognition provider that publishes the assessment; defaults to source. */
  readonly providerId?: string;
  readonly limits: SpatialWorkLimits;
  readonly clock: () => number;
}

export interface InterpretSpatialResult {
  readonly interpretation: SpatialInterpretationView;
  readonly assessments: readonly SpatialAssessment[];
  readonly informationNeeds: readonly SpatialInformationNeed[];
  readonly assessment: SpatialAssessmentStatus;
  readonly partialReasons: readonly SpatialPartialReason[];
}

const MAX_FEATURES_PER_CANDIDATE = 32;

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function featureHolds(
  feature: SpatialArchetypeFeature,
  projection: SpatialProjection,
): boolean | undefined {
  const geometry = projection.geometry;
  const topology = projection.topology;
  switch (feature.kind) {
    case "region-count":
      return geometry === undefined
        ? undefined
        : geometry.freeRegions.length >= (feature.value ?? 1);
    case "surface-count":
      return geometry === undefined
        ? undefined
        : (geometry.surfaces?.length ?? 0) >= (feature.value ?? 1);
    case "object-count":
      return geometry === undefined
        ? undefined
        : (geometry.objects?.filter((object) => object.state === "present")
            .length ?? 0) >= (feature.value ?? 1);
    case "object-kind":
      return geometry?.objects === undefined ||
        feature.nativeKind === undefined
        ? undefined
        : geometry.objects.some(
            (object) =>
              object.state === "present" &&
              object.nativeKind === feature.nativeKind,
          );
    case "transition":
      return topology === undefined
        ? undefined
        : topology.edges.some(
            (edge) => edge.relation === "transition_link",
          );
    case "unknown":
      return geometry === undefined && topology === undefined
        ? undefined
        : (geometry?.unknowns.length ?? 0) > 0 ||
            (topology?.unknownSeams.length ?? 0) > 0;
    case "boundary":
      return geometry === undefined
        ? undefined
        : geometry.boundaries.length > 0;
    case "slope-above":
      return geometry?.surfaces === undefined
        ? undefined
        : geometry.surfaces.some(
            (surface) =>
              surface.maxSlope !== undefined &&
              surface.maxSlope > (feature.value ?? 0),
          );
    case "organization-group-count":
      return projection.organization === undefined
        ? undefined
        : projection.organization.groups.length >= (feature.value ?? 1);
  }
}

function applicability(
  archetype: SpatialArchetype,
  projection: SpatialProjection,
): { readonly applicable: boolean; readonly known: boolean; readonly notes: readonly string[] } {
  const rule: SpatialArchetypeApplicability | undefined =
    archetype.applicability;
  if (rule === undefined) {
    return { applicable: true, known: true, notes: [] };
  }
  const scope = projection.scope;
  if (
    rule.representations !== undefined &&
    !rule.representations.includes(scope.representation)
  ) {
    return { applicable: false, known: true, notes: [] };
  }
  if (rule.gameId !== undefined) {
    if (scope.gameId === undefined) {
      return {
        applicable: true,
        known: false,
        notes: [
          "the game identity is unknown, so prototype applicability is unverified",
        ],
      };
    }
    if (rule.gameId !== scope.gameId) {
      return { applicable: false, known: true, notes: [] };
    }
  }
  if (rule.gameVersions !== undefined && rule.gameVersions.length > 0) {
    if (scope.gameVersion === undefined) {
      return {
        applicable: true,
        known: false,
        notes: ["the game version is unknown, so applicability is unverified"],
      };
    }
    if (!rule.gameVersions.includes(scope.gameVersion)) {
      return {
        applicable: false,
        known: true,
        notes: [],
      };
    }
  }
  return { applicable: true, known: true, notes: [] };
}

function evidenceSlice(
  projection: SpatialProjection,
  limit: number,
): EvidenceRef[] {
  return projection.evidence.slice(0, Math.max(0, limit));
}

function informationNeedsFor(
  candidateId: string,
  archetype: SpatialArchetype,
  missing: readonly SpatialArchetypeFeature[],
): SpatialInformationNeed[] {
  return missing.slice(0, 8).map((feature) => ({
    id: `need:${candidateId}:${feature.id}`,
    question: `Does the structure exhibit ${feature.label}?`,
    missingEvidence:
      "The feature was not observed in the bounded spatial projection.",
    suggestedObservation:
      archetype.verificationQueries?.[0] ??
      "inspect the structure with a bounded spatial read",
  }));
}

export function interpretSpatialStructure(
  input: InterpretSpatialInput,
): InterpretSpatialResult {
  const maxCandidates = Math.min(
    64,
    Math.max(0, input.limits.maxGraphNodes),
  );
  const evidenceLimit = Math.min(
    16,
    Math.max(0, input.limits.maxRelationCandidates),
  );
  const selectedArchetypes = input.archetypes.slice(0, maxCandidates);
  const omittedArchetypes = input.archetypes.length > selectedArchetypes.length;
  let truncatedFeatures = false;
  const partialReasons: SpatialPartialReason[] =
    maxCandidates === 0 ||
    evidenceLimit === 0 ||
    omittedArchetypes
      ? ["budget"]
      : [];
  const candidates: SpatialInterpretationCandidate[] = [];
  const assessments: SpatialAssessment[] = [];
  const informationNeeds: SpatialInformationNeed[] = [];
  const notes: string[] = [];
  const createdAt = input.clock();

  for (const archetype of selectedArchetypes) {
    const rule = applicability(archetype, input.projection);
    if (!rule.applicable) {
      continue;
    }
    const requiredAll = archetype.features.filter(
      (feature) => feature.role === "required",
    );
    const optionalAll = archetype.features.filter(
      (feature) => feature.role === "optional",
    );
    const contradictingAll = archetype.features.filter(
      (feature) => feature.role === "contradicting",
    );
    const required = requiredAll.slice(0, MAX_FEATURES_PER_CANDIDATE);
    const optional = optionalAll.slice(0, MAX_FEATURES_PER_CANDIDATE);
    const contradicting = contradictingAll.slice(
      0,
      MAX_FEATURES_PER_CANDIDATE,
    );
    const unassessedRequired =
      requiredAll.length > required.length;
    const unassessedContradicting =
      contradictingAll.length > contradicting.length;
    if (
      unassessedRequired ||
      unassessedContradicting ||
      optionalAll.length > optional.length
    ) {
      truncatedFeatures = true;
    }

    const missing: SpatialArchetypeFeature[] = [];
    let requiredHeld = 0;
    for (const feature of required) {
      const holds = featureHolds(feature, input.projection);
      if (holds === true) {
        requiredHeld += 1;
      } else {
        missing.push(feature);
      }
    }
    let contradicted = false;
    for (const feature of contradicting) {
      if (featureHolds(feature, input.projection) === true) {
        contradicted = true;
        break;
      }
    }
    const optionalHeld = optional.filter(
      (feature) => featureHolds(feature, input.projection) === true,
    ).length;

    let assessment: SpatialAssessmentStatus;
    if (contradicted) {
      assessment = "contradicted";
    } else if (
      required.length > 0 &&
      missing.length === 0 &&
      rule.known &&
      !unassessedRequired &&
      !unassessedContradicting
    ) {
      assessment = "supported";
    } else if (
      requiredHeld > 0 ||
      optionalHeld > 0 ||
      missing.length < required.length
    ) {
      assessment = "hypothesis";
    } else {
      assessment = "undetermined";
    }

    const candidateId = `candidate:${hashText(
      `${archetype.namespace}:${archetype.id}:${archetype.revision}`,
    ).slice(0, 16)}`;
    const supportingEvidence =
      assessment === "supported" || assessment === "hypothesis"
        ? evidenceSlice(input.projection, evidenceLimit)
        : [];
    const candidateInformation = informationNeedsFor(
      candidateId,
      archetype,
      missing,
    );
    const candidate: SpatialInterpretationCandidate = {
      id: candidateId,
      namespace: archetype.namespace,
      archetypeId: archetype.id,
      label: archetype.label,
      assessment,
      supportingEvidence,
      contradictingEvidence: [],
      unobservedFeatures: missing.map((feature) => feature.label),
      ...(archetype.verificationQueries === undefined
        ? {}
        : {
            verification: {
              status:
                missing.length === 0 ? ("complete" as const) : ("partial" as const),
              remainingQueries: archetype.verificationQueries.slice(0, 8),
            },
          }),
    };
    candidates.push(candidate);
    if (rule.notes.length > 0) {
      notes.push(`${archetype.id}: ${rule.notes.join("; ")}`);
    }
    informationNeeds.push(...candidateInformation);

    assessments.push({
      ref: {
        providerId:
          input.providerId ?? input.projection.scope.sourceProviderId,
        resourceType: "spatial-assessment",
        resourceId: `spatial-assessment:${hashText(
          [
            input.projection.ref.resourceId,
            archetype.namespace,
            archetype.id,
            archetype.revision,
          ].join("\u0000"),
        )}`,
      },
      scope: input.projection.scope,
      subjectRefs: [input.projection.ref],
      status: assessment,
      evidence: [
        ...supportingEvidence,
        ...candidate.contradictingEvidence,
      ],
      validity: input.projection.validity,
      basedOnRevision:
        input.projection.ref.revision ??
        input.projection.algorithmVersion,
      createdAt,
      ...(candidateInformation.length === 0
        ? {}
        : { informationNeeds: candidateInformation }),
    });
  }

  if (truncatedFeatures && !partialReasons.includes("budget")) {
    partialReasons.push("budget");
  }
  const aggregate: SpatialAssessmentStatus = candidates.some(
    (candidate) => candidate.assessment === "contradicted",
  )
    ? "contradicted"
    : candidates.some((candidate) => candidate.assessment === "supported")
      ? "supported"
      : candidates.some((candidate) => candidate.assessment === "hypothesis")
        ? "hypothesis"
        : "undetermined";

  const knowledgeDependencies: SpatialDependencyRef[] = [];
  const seenKnowledge = new Set<string>();
  for (const archetype of input.archetypes.slice(0, maxCandidates)) {
    const id = `${archetype.namespace}:${archetype.id}`;
    const key = `${id}@${archetype.revision}`;
    if (seenKnowledge.has(key)) {
      continue;
    }
    seenKnowledge.add(key);
    knowledgeDependencies.push({
      kind: "knowledge",
      id,
      version: archetype.revision,
    });
  }
  const interpretation: SpatialInterpretationView = {
    candidates,
    knowledgeDependencies,
    modelCalls: 0,
    ...(notes.length === 0 ? {} : { notes }),
  };
  return {
    interpretation,
    assessments,
    informationNeeds,
    assessment: aggregate,
    partialReasons,
  };
}

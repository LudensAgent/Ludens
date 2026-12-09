/**
 * P7 Behavioral Traits. Traits are reviewed, revisable tendencies inferred from
 * multiple contexts; a single behavior or an externally constrained behavior
 * is not promoted to a trait. Traits never change goals, permissions or actions.
 */

import type {
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  BehavioralTrait,
  BehavioralTraitRevision,
  TraitEvidence,
} from "@ludensagent/cognitive-resources/cognition/economics/types";
import {
  parseBehavioralTrait,
  parseBehavioralTraitRevision,
  parseTraitEvidence,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import { invalid } from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  appendRevisionDocument,
  currentRevisionDocument,
} from "@ludensagent/cognitive-resources/cognition/revision-chain";

export interface CreateBehavioralTraitInput {
  readonly id: string;
  readonly revision: BehavioralTraitRevision;
}

export function createBehavioralTrait(
  input: CreateBehavioralTraitInput,
): BehavioralTrait {
  const revision = parseBehavioralTraitRevision(input.revision, "revision");
  return parseBehavioralTrait({
    id: input.id,
    revisions: [{ ...revision, supersedes: undefined }],
    currentRevisionId: revision.id,
  });
}

export function reviseBehavioralTrait(
  trait: BehavioralTrait,
  revision: BehavioralTraitRevision,
  options: { readonly expectedCurrentRevisionId: string },
): BehavioralTrait {
  const current = parseBehavioralTrait(trait);
  const parsed = parseBehavioralTraitRevision(revision, "revision");
  return appendRevisionDocument(
    current,
    parsed,
    options.expectedCurrentRevisionId,
    (value: unknown) => parseBehavioralTrait(value),
  );
}

export function currentBehavioralTraitRevision(
  trait: BehavioralTrait,
): BehavioralTraitRevision {
  return currentRevisionDocument(parseBehavioralTrait(trait));
}

export interface InferTraitCandidateInput {
  readonly id: string;
  readonly revisionId: string;
  readonly revisionLabel: string;
  readonly name: string;
  readonly statement: string;
  readonly observations: readonly TraitEvidence[];
  readonly at: number;
  readonly sourceRefs?: readonly ResourceRef[];
  readonly evidence?: readonly EvidenceRef[];
}

/**
 * A candidate requires at least two independently evidenced supporting
 * observations in at least two contexts. External constraints are excluded
 * from trait evidence. Counter-evidence is retained but never auto-retires or
 * activates the trait.
 */
export function inferBehavioralTraitCandidate(
  input: InferTraitCandidateInput,
): BehavioralTrait | undefined {
  const observations = input.observations.map((observation, index) =>
    parseTraitEvidence(observation, `observations[${index}]`),
  );
  const unconstrained = observations.filter(
    (observation) => observation.externalConstraint === undefined,
  );
  const supporting = unconstrained.filter(
    (observation) => observation.kind === "supports",
  );
  const counter = unconstrained.filter(
    (observation) => observation.kind === "counters",
  );
  const evidenceIds = new Set(
    supporting.flatMap((entry) => entry.evidence.map((ref) => ref.id)),
  );
  const contexts = new Set(supporting.map((entry) => entry.context));
  if (supporting.length < 2 || evidenceIds.size < 2 || contexts.size < 2) {
    return undefined;
  }
  const confidence =
    counter.length === 0 && supporting.length >= 3
      ? ({ kind: "qualitative", level: "medium" } as const)
      : ({ kind: "qualitative", level: "low" } as const);
  const revision = parseBehavioralTraitRevision({
    id: input.revisionId,
    revision: input.revisionLabel,
    name: input.name,
    statement: input.statement,
    status: "candidate",
    supporting,
    counter,
    contexts: [...contexts].sort(),
    confidence,
    lastReviewedAt: input.at,
    sourceRefs: input.sourceRefs ?? [],
    evidence: [
      ...supporting.flatMap((entry) => entry.evidence),
      ...counter.flatMap((entry) => entry.evidence),
      ...(input.evidence ?? []),
    ],
    createdAt: input.at,
  });
  return createBehavioralTrait({ id: input.id, revision });
}

export interface BehavioralTraitAssessment {
  readonly status: BehavioralTraitRevision["status"];
  readonly supporting: number;
  readonly counter: number;
  readonly contexts: readonly string[];
  readonly confidence: BehavioralTraitRevision["confidence"];
  readonly strength?: number;
}

export function assessBehavioralTrait(
  trait: BehavioralTrait,
): BehavioralTraitAssessment {
  const revision = currentBehavioralTraitRevision(trait);
  return {
    status: revision.status,
    supporting: revision.supporting.length,
    counter: revision.counter.length,
    contexts: revision.contexts,
    confidence: revision.confidence,
    ...(revision.strength === undefined
      ? {}
      : { strength: revision.strength }),
  };
}

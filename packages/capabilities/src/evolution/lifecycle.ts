/**
 * L6.5 publish and lifecycle facts.
 *
 * These functions only report which Registry gates or retirement conditions
 * apply. They never publish, deprecate, disable, revoke, or choose a source to
 * retire; the trusted Registry mutation remains the sole authority.
 */

import type {
  PublishFacts,
  PublishFactsInput,
  SourceRetirementAssessment,
  SourceRetirementInput,
} from "@ludensagent/capabilities/evolution/types";
import { invalidInput } from "@ludensagent/capabilities/registry/errors";
import {
  assertKnownKeys,
  deepFreeze,
  isPlainObject,
  readArray,
  readNonEmptyString,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";

export function assessPublishFacts(input: PublishFactsInput): PublishFacts {
  if (!isPlainObject(input)) {
    throw invalidInput("input", "must be a plain object");
  }
  assertKnownKeys(
    input as unknown as Record<string, unknown>,
    [
      "target",
      "candidateRevision",
      "currentCandidateHead",
      "hasPassedValidation",
      "hasObservedTrial",
      "dependencyRefs",
    ],
    "input",
  );
  if (input.target !== "base" && input.target !== "candidate") {
    throw invalidInput("input.target", 'must be "base" or "candidate"');
  }
  if (
    typeof input.hasPassedValidation !== "boolean" ||
    typeof input.hasObservedTrial !== "boolean"
  ) {
    throw invalidInput(
      "input",
      "hasPassedValidation and hasObservedTrial must be booleans",
    );
  }
  const dependencyRefs = readArray(
    input.dependencyRefs,
    "input.dependencyRefs",
  ).map((entry, index) =>
    validateSkillRef(entry, `input.dependencyRefs[${index}]`),
  );

  const blockers: string[] = [];
  if (input.target === "candidate") {
    if (
      !Number.isInteger(input.candidateRevision) ||
      input.candidateRevision === undefined ||
      input.candidateRevision < 1
    ) {
      throw invalidInput(
        "input.candidateRevision",
        "must be a positive integer for candidate publication",
      );
    }
    if (input.currentCandidateHead === undefined) {
      throw invalidInput(
        "input.currentCandidateHead",
        "is required for candidate publication",
      );
    }
    if (input.candidateRevision !== input.currentCandidateHead) {
      blockers.push("candidate_not_head");
    }
    if (!input.hasPassedValidation) {
      blockers.push("passed_validation_missing");
    }
    if (!input.hasObservedTrial) {
      blockers.push("observed_trial_missing");
    }
  } else if (!input.hasPassedValidation) {
    blockers.push("passed_validation_missing");
  }

  return deepFreeze({
    suppliedGatesSatisfied: blockers.length === 0,
    blockers,
    facts: {
      target: input.target,
      currentCandidateHead: input.currentCandidateHead ?? null,
      hasPassedValidation: input.hasPassedValidation,
      hasObservedTrial: input.hasObservedTrial,
      dependencyCount: dependencyRefs.length,
    },
  });
}

export function assessSourceRetirement(
  input: SourceRetirementInput,
): SourceRetirementAssessment {
  if (!isPlainObject(input)) {
    throw invalidInput("input", "must be a plain object");
  }
  assertKnownKeys(
    input as unknown as Record<string, unknown>,
    [
      "source",
      "replacement",
      "explicitRequest",
      "replacementPublished",
      "replacementHasPassedValidation",
      "replacementHasObservedTrial",
      "dependentRefs",
      "replacementLineageSources",
      "sourceStillHasIndependentUse",
      "sourceHasPublishedRelease",
      "historicalExecutionRefs",
    ],
    "input",
  );
  const source = validateSkillRef(input.source, "input.source");
  const replacement = validateSkillRef(input.replacement, "input.replacement");
  for (const key of [
    "explicitRequest",
    "replacementPublished",
    "replacementHasPassedValidation",
    "replacementHasObservedTrial",
    "sourceStillHasIndependentUse",
    "sourceHasPublishedRelease",
  ] as const) {
    if (typeof input[key] !== "boolean") {
      throw invalidInput(`input.${key}`, "must be a boolean");
    }
  }
  const dependents = readArray(
    input.dependentRefs,
    "input.dependentRefs",
  ).map((entry, index) =>
    validateSkillRef(entry, `input.dependentRefs[${index}]`),
  );
  const historical = readArray(
    input.historicalExecutionRefs,
    "input.historicalExecutionRefs",
  ).map((entry, index) =>
    readNonEmptyString(entry, `input.historicalExecutionRefs[${index}]`),
  );
  const replacementLineage = readArray(
    input.replacementLineageSources,
    "input.replacementLineageSources",
  ).map((entry, index) =>
    validateSkillRef(entry, `input.replacementLineageSources[${index}]`),
  );
  if (source.contentHash === replacement.contentHash && source.skillId === replacement.skillId) {
    throw invalidInput(
      "input.replacement",
      "must be a different exact SkillRef from the source",
    );
  }

  const blockers: string[] = [];
  if (!input.explicitRequest) {
    blockers.push("explicit_request_required");
  }
  if (!input.replacementPublished) {
    blockers.push("replacement_release_missing");
  }
  if (!input.replacementHasPassedValidation) {
    blockers.push("replacement_not_validated");
  }
  if (!input.replacementHasObservedTrial) {
    blockers.push("replacement_not_trialed");
  }
  const sourceKey = JSON.stringify([
    source.namespace,
    source.skillId,
    source.version,
    source.contentHash,
  ]);
  const replacementSources = new Set(
    replacementLineage.map((ref) =>
      JSON.stringify([
        ref.namespace,
        ref.skillId,
        ref.version,
        ref.contentHash,
      ]),
    ),
  );
  if (!replacementSources.has(sourceKey)) {
    blockers.push("replacement_lineage_missing_source");
  }
  if (dependents.length > 0) {
    blockers.push("source_has_dependents");
  }
  if (input.sourceStillHasIndependentUse) {
    blockers.push("source_still_has_independent_use");
  }
  const notes: string[] = [];
  if (input.sourceHasPublishedRelease) {
    notes.push("source_release_remains_readable");
  }
  if (historical.length > 0) {
    notes.push("historical_executions_remain_readable");
  }

  return deepFreeze({
    allowed: blockers.length === 0,
    recommended: blockers.length === 0,
    blockers,
    notes,
  });
}

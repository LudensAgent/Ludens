import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assessPublishFacts,
  assessSourceRetirement,
} from "@ludensagent/capabilities/evolution";
import { RegistryError } from "@ludensagent/capabilities/registry";

import { baseRef, derivedDefinition, refOf } from "./evolution-helpers.ts";

const candidateRef = refOf(derivedDefinition());
const sourceRef = baseRef;
const replacementRef = refOf(
  derivedDefinition({ skillId: "travel-unified" }),
);

test("publish facts expose the supplied Registry gates without bypassing them", () => {
  const notHead = assessPublishFacts({
    target: "candidate",
    candidateRevision: 1,
    currentCandidateHead: 2,
    hasPassedValidation: true,
    hasObservedTrial: true,
    dependencyRefs: [baseRef],
  });
  assert.equal(notHead.suppliedGatesSatisfied, false);
  assert.ok(notHead.blockers.includes("candidate_not_head"));

  const missingEvidence = assessPublishFacts({
    target: "candidate",
    candidateRevision: 2,
    currentCandidateHead: 2,
    hasPassedValidation: false,
    hasObservedTrial: false,
    dependencyRefs: [baseRef],
  });
  assert.equal(missingEvidence.suppliedGatesSatisfied, false);
  assert.ok(missingEvidence.blockers.includes("passed_validation_missing"));
  assert.ok(missingEvidence.blockers.includes("observed_trial_missing"));

  const base = assessPublishFacts({
    target: "base",
    hasPassedValidation: true,
    hasObservedTrial: false,
    dependencyRefs: [],
  });
  assert.equal(base.suppliedGatesSatisfied, true);
  assert.deepEqual(base.blockers, []);
  assert.equal(base.facts.target, "base");
  assert.equal(base.facts.dependencyCount, 0);

  assert.throws(
    () =>
      assessPublishFacts({
        target: "candidate",
        candidateRevision: 0,
        hasPassedValidation: true,
        hasObservedTrial: true,
        dependencyRefs: [],
      }),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

test("retirement requires an explicit request and a validated, trialed replacement", () => {
  const notRequested = assessSourceRetirement({
    source: sourceRef,
    replacement: replacementRef,
    explicitRequest: false,
    replacementPublished: true,
    replacementHasPassedValidation: true,
    replacementHasObservedTrial: true,
    dependentRefs: [],
    replacementLineageSources: [sourceRef, replacementRef],
    sourceStillHasIndependentUse: false,
    sourceHasPublishedRelease: true,
    historicalExecutionRefs: [],
  });
  assert.equal(notRequested.allowed, false);
  assert.ok(notRequested.blockers.includes("explicit_request_required"));

  const notReady = assessSourceRetirement({
    source: sourceRef,
    replacement: replacementRef,
    explicitRequest: true,
    replacementPublished: false,
    replacementHasPassedValidation: false,
    replacementHasObservedTrial: false,
    dependentRefs: [candidateRef],
    replacementLineageSources: [sourceRef],
    sourceStillHasIndependentUse: true,
    sourceHasPublishedRelease: true,
    historicalExecutionRefs: ["execution-1"],
  });
  assert.equal(notReady.allowed, false);
  assert.ok(notReady.blockers.includes("replacement_release_missing"));
  assert.ok(notReady.blockers.includes("replacement_not_validated"));
  assert.ok(notReady.blockers.includes("replacement_not_trialed"));
  assert.ok(notReady.blockers.includes("source_has_dependents"));
  assert.ok(notReady.blockers.includes("source_still_has_independent_use"));
  assert.equal(notReady.recommended, false);

  const ready = assessSourceRetirement({
    source: sourceRef,
    replacement: replacementRef,
    explicitRequest: true,
    replacementPublished: true,
    replacementHasPassedValidation: true,
    replacementHasObservedTrial: true,
    dependentRefs: [],
    replacementLineageSources: [sourceRef],
    sourceStillHasIndependentUse: false,
    sourceHasPublishedRelease: true,
    historicalExecutionRefs: ["execution-1"],
  });
  assert.equal(ready.allowed, true);
  assert.deepEqual(ready.blockers, []);
  assert.equal(ready.recommended, true);

  const missingLineage = assessSourceRetirement({
    source: sourceRef,
    replacement: replacementRef,
    explicitRequest: true,
    replacementPublished: true,
    replacementHasPassedValidation: true,
    replacementHasObservedTrial: true,
    dependentRefs: [],
    replacementLineageSources: [replacementRef],
    sourceStillHasIndependentUse: false,
    sourceHasPublishedRelease: true,
    historicalExecutionRefs: [],
  });
  assert.equal(missingLineage.allowed, false);
  assert.ok(
    missingLineage.blockers.includes("replacement_lineage_missing_source"),
  );

  assert.throws(
    () =>
      assessSourceRetirement({
        source: sourceRef,
        replacement: { ...replacementRef, version: "latest" },
        explicitRequest: true,
        replacementPublished: true,
        replacementHasPassedValidation: true,
        replacementHasObservedTrial: true,
        dependentRefs: [],
        replacementLineageSources: [sourceRef],
        sourceStillHasIndependentUse: false,
        sourceHasPublishedRelease: true,
        historicalExecutionRefs: [],
      }),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

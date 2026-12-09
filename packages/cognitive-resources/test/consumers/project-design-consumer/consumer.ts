/**
 * Compile-only fixture: project design assets can keep role, exact revision,
 * project/world scope and evidence separate using shared references.
 * Blueprint/plan envelopes here are test-local sketches, not production types.
 */

import {
  parseEvidenceRef,
  parseProvenance,
  parseResourceRef,
  type EvidenceRef,
  type Provenance,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";

interface FixtureAssetBase {
  readonly ref: ResourceRef;
  readonly scope: ResourceScope;
  readonly provenance: Provenance;
}

export interface FixtureSiteFacts extends FixtureAssetBase {
  readonly role: "site-facts";
}

export interface FixtureProjectRequirements extends FixtureAssetBase {
  readonly role: "requirements";
}

export interface FixtureDesiredDesign extends FixtureAssetBase {
  readonly role: "desired-design";
  readonly representation: "planar" | "topology";
}

export interface FixtureCandidatePlan extends FixtureAssetBase {
  readonly role: "candidate-plan";
}

export interface FixtureProgressEvidence extends FixtureAssetBase {
  readonly role: "progress-evidence";
}

export interface FixtureProjectEnvelope {
  readonly projectScope: ResourceScope;
  readonly siteScope: ResourceScope;
  readonly requirements: FixtureProjectRequirements;
  readonly blueprintV7: FixtureDesiredDesign;
  readonly blueprintV8: FixtureDesiredDesign;
  readonly planP3: FixtureCandidatePlan;
  readonly siteEvidence: readonly EvidenceRef[];
  readonly progressAsset: FixtureProgressEvidence;
  readonly progressEvidence: readonly EvidenceRef[];
}

const projectScope: ResourceScope = { type: "project", projectId: "project:1" };
const siteScope: ResourceScope = { type: "world", worldId: "world:1" };

const requirementsRef = parseResourceRef({
  providerId: "fixture.projects:requirements",
  resourceType: "fixture.project.requirements",
  resourceId: "requirements:house",
  revision: "r1",
});
const blueprintV7Ref = parseResourceRef({
  providerId: "fixture.projects:design",
  resourceType: "fixture.project.blueprint",
  resourceId: "blueprint:house",
  revision: "v7",
  contentHash: "sha256:blueprint-v7",
});
const blueprintV8Ref = parseResourceRef({
  ...blueprintV7Ref,
  revision: "v8",
  contentHash: "sha256:blueprint-v8",
});
const planP3Ref = parseResourceRef({
  providerId: "fixture.projects:plan",
  resourceType: "fixture.project.construction-plan",
  resourceId: "plan:house",
  revision: "p3",
});
const siteRef = parseResourceRef({
  providerId: "fixture.spatial:facts",
  resourceType: "fixture.spatial.window",
  resourceId: "site-1",
  revision: "world-r4",
});
const progressRef = parseResourceRef({
  providerId: "fixture.execution:evidence",
  resourceType: "fixture.execution.fact",
  resourceId: "placement-12",
  revision: "exec-r2",
});

const userSuppliedGoal = parseProvenance({
  kind: "user_supplied",
  recordedAt: 1_000,
  sourceId: "user:design-brief",
});
const userSuppliedObservation = parseProvenance({
  kind: "user_supplied",
  recordedAt: 1_001,
  sourceId: "user:site-photo",
});
const executionProvenance = parseProvenance({
  kind: "execution_result",
  recordedAt: 1_002,
  sourceId: "fixture.execution:run-1",
});

const progressEvidence = parseEvidenceRef({
  id: "evidence:placement-12",
  source: progressRef,
  relation: "supports",
  excerpt: "Observed placement.",
});

export function recordObservedSite(
  asset: FixtureSiteFacts,
): ResourceRef {
  return asset.ref;
}

export function buildFixtureProjectEnvelope(): FixtureProjectEnvelope {
  return {
    projectScope,
    siteScope,
    requirements: {
      role: "requirements",
      ref: requirementsRef,
      scope: projectScope,
      provenance: userSuppliedGoal,
    },
    blueprintV7: {
      role: "desired-design",
      ref: blueprintV7Ref,
      scope: projectScope,
      provenance: userSuppliedGoal,
      representation: "planar",
    },
    blueprintV8: {
      role: "desired-design",
      ref: blueprintV8Ref,
      scope: projectScope,
      provenance: userSuppliedGoal,
      representation: "topology",
    },
    planP3: {
      role: "candidate-plan",
      ref: planP3Ref,
      scope: projectScope,
      provenance: userSuppliedGoal,
    },
    // Holding a world evidence ref does not grant world access; projectScope
    // and siteScope stay separate.
    siteEvidence: [
      parseEvidenceRef({
        id: "evidence:site-r4",
        source: siteRef,
        relation: "observed_at",
      }),
    ],
    progressAsset: {
      role: "progress-evidence",
      ref: progressRef,
      scope: projectScope,
      provenance: executionProvenance,
    },
    progressEvidence: [progressEvidence],
  };
}

const desiredDesign: FixtureDesiredDesign = {
  role: "desired-design",
  ref: blueprintV7Ref,
  scope: projectScope,
  provenance: userSuppliedObservation,
  representation: "topology",
};
void desiredDesign;

// @ts-expect-error desired design is not observed site facts.
recordObservedSite(desiredDesign);

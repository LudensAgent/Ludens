import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createBlueprint,
  createDesignStudy,
  createPlan,
  createProject,
  readPlanRevision,
  readBlueprintRevision,
  reviseBlueprint,
  setCurrentPlanRef,
  transitionProject,
  type BlueprintRevisionInput,
  type DesignAlternative,
} from "@ludensagent/cognitive-resources/cognition";
import {
  SCOPE,
  evidence,
} from "./cognition-test-helpers.ts";

const PROJECTION = {
  providerId: "spatial",
  resourceType: "spatial-projection",
  resourceId: "projection-1",
  revision: "r1",
};

test("S2 closes project → design → blueprint v1/v2 → plan without silent rebinding", () => {
  const project = transitionProject(
    createProject({
      id: "project-1",
      title: "Workshop",
      scope: { resourceScope: SCOPE },
      at: 1,
    }),
    "active",
    { at: 2 },
  );

  const alternative: DesignAlternative = {
    id: "a1",
    title: "single room",
    summary: "one room",
    coverage: [
      {
        requirementId: "req-1",
        status: "covered",
        evidence: [evidence("coverage")],
      },
    ],
    constraints: [],
    tradeoffs: [],
    risks: [],
    resourceEstimates: [],
    spatialRefs: [PROJECTION],
    evidence: [evidence("alternative")],
  };
  const design = createDesignStudy({
    id: "design-1",
    revision: "study-r1",
    projectId: project.id,
    requirements: [
      {
        id: "req-1",
        statement: "has a room",
        kind: "functional",
        priority: "required",
      },
    ],
    alternatives: [alternative],
    at: 3,
  });
  const designRef = {
    providerId: "cognitive",
    resourceType: "design",
    resourceId: design.id,
    revision: design.revision,
  };

  const blueprintRevision = (
    id: string,
    revision: string,
    createdAt: number,
  ): BlueprintRevisionInput => ({
    id,
    revision,
    intent: {
      statement: "build the room",
      requirementIds: ["req-1"],
      designRef,
      designAlternativeId: alternative.id,
    },
    components: [],
    relations: [],
    constraints: [],
    validation: [],
    representation: { kind: "topological", nodes: [] },
    provenance: {
      recordedAt: createdAt,
      designRef,
      designAlternativeId: alternative.id,
      requirementIds: ["req-1"],
      spatialRefs: [PROJECTION],
      knowledgeRefs: [],
      evidence: [evidence(`blueprint-${id}`)],
    },
    createdAt,
  });

  const blueprintV1 = createBlueprint({
    id: "blueprint-1",
    projectId: project.id,
    revision: blueprintRevision("rev-1", "v1", 4),
  });
  const blueprintRefV1 = {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: blueprintV1.id,
    revision: "rev-1",
  };
  const plan = createPlan({
    id: "plan-1",
    projectId: project.id,
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "draft",
      activities: [],
      designRef,
      blueprintRef: blueprintRefV1,
      createdAt: 5,
    },
  });
  const planRef = {
    providerId: "cognitive",
    resourceType: "plan",
    resourceId: plan.id,
    revision: "rev-1",
  };
  const bound = setCurrentPlanRef(project, planRef, { at: 6 });
  assert.deepEqual(bound.currentPlanRef, planRef);

  const blueprintV2 = reviseBlueprint(
    blueprintV1,
    blueprintRevision("rev-2", "v2", 7),
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(blueprintV2.currentRevisionId, "rev-2");
  assert.equal(
    readBlueprintRevision(blueprintV1, "rev-1").revision,
    "v1",
    "blueprint v1 remains readable after v2",
  );
  const planV1 = readPlanRevision(plan, "rev-1");
  assert.deepEqual(
    planV1.blueprintRef,
    blueprintRefV1,
    "plan v1 must keep blueprint v1 after v2",
  );
  assert.deepEqual(
    planV1.designRef,
    designRef,
    "plan v1 must keep the exact design snapshot",
  );
  assert.deepEqual(bound.currentPlanRef, planRef);
});

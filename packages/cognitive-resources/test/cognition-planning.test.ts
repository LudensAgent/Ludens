import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  analyzePlanRevision,
  createPlan,
  currentPlanRevision,
  readPlanRevision,
  revisePlan,
  setCurrentPlanRef,
  type PlanRevisionInput,
} from "@ludensagent/cognitive-resources/cognition";
import { parsePlan } from "@ludensagent/cognitive-resources/cognition/planning/validation";
import {
  SCOPE,
  baseProject,
  evidence,
  expectInvalid,
  expectNotFound,
} from "./cognition-test-helpers.ts";

function revision(
  overrides: Partial<PlanRevisionInput> = {},
): PlanRevisionInput {
  return {
    id: "rev-1",
    revision: "v1",
    status: "draft",
    activities: [],
    createdAt: 1,
    ...overrides,
  };
}

function activity(id: string, dependsOn: readonly string[] = []) {
  return {
    id,
    objective: `do ${id}`,
    dependsOn,
    resourceRequirements: [],
    constraints: [],
    validation: [],
  };
}

test("plan creation records assumptions, activities and exact revisions", () => {
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision({
      assumptions: [
        {
          id: "a1",
          statement: "site is stable",
          status: "supported",
          evidence: [evidence("site")],
        },
      ],
      designRef: {
        providerId: "cognitive",
        resourceType: "design",
        resourceId: "study-1",
        revision: "rev-1",
      },
      evidence: [evidence("plan")],
      constraints: [
        {
          id: "pc1",
          kind: "resource",
          status: "unknown",
          description: "stock unknown",
          evidence: [],
        },
      ],
      validation: [
        {
          id: "pv1",
          statement: "plan accepted",
          kind: "predicate",
          status: "unknown",
          evidence: [],
        },
      ],
      activities: [
        {
          ...activity("build"),
          resourceRequirements: [
            {
              id: "ar1",
              resource: {
                providerId: "world",
                resourceType: "material",
                resourceId: "stone",
              },
              kind: "material",
              criticality: "optional",
            },
          ],
          constraints: [
            {
              id: "ac1",
              kind: "capability",
              status: "unknown",
              description: "masonry skill unknown",
              evidence: [],
            },
          ],
          validation: [
            {
              id: "v1",
              statement: "wall exists",
              kind: "observation",
              status: "pending",
              evidence: [],
            },
          ],
        },
      ],
      resourceRequirements: [
        {
          id: "r1",
          resource: {
            providerId: "world",
            resourceType: "material",
            resourceId: "planks",
          },
          kind: "material",
          criticality: "required",
        },
      ],
    }),
  });
  assert.equal(plan.currentRevisionId, "rev-1");
  const current = currentPlanRevision(plan);
  assert.equal(current.status, "draft");
  assert.equal(current.assumptions[0]?.status, "supported");
  assert.equal(current.activities[0]?.validation[0]?.status, "pending");
  assert.deepEqual(readPlanRevision(plan, "rev-1"), current);
  expectNotFound(
    () => readPlanRevision(plan, "missing"),
    "unknown plan revision",
  );
  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(current));
});

test("plan assumptions require evidence for supported or contradicted claims", () => {
  expectInvalid(
    () =>
      createPlan({
        id: "plan-1",
        projectId: "project-1",
        revision: revision({
          assumptions: [
            {
              id: "a1",
              statement: "site is stable",
              status: "supported",
              evidence: [],
            },
          ],
        }),
      }),
    "plan.revision.assumptions[0].evidence",
    "supported without evidence",
  );
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision({
      assumptions: [
        {
          id: "a1",
          statement: "site is unknown",
          status: "unknown",
          evidence: [],
        },
      ],
    }),
  });
  assert.equal(currentPlanRevision(plan).assumptions[0]?.status, "unknown");
});

test("plan activities reject unknown, self and cyclic dependencies", () => {
  expectInvalid(
    () =>
      createPlan({
        id: "plan-1",
        projectId: "project-1",
        revision: revision({
          activities: [activity("a1", ["missing"])],
        }),
      }),
    "plan.revision.activities.dependsOn",
    "unknown dependency",
  );
  expectInvalid(
    () =>
      createPlan({
        id: "plan-1",
        projectId: "project-1",
        revision: revision({
          activities: [activity("a1", ["a1"])],
        }),
      }),
    "plan.revision.activities.dependsOn",
    "self dependency",
  );
  expectInvalid(
    () =>
      createPlan({
        id: "plan-1",
        projectId: "project-1",
        revision: revision({
          activities: [activity("a1", ["a2"]), activity("a2", ["a1"])],
        }),
      }),
    "plan.revision.activities.dependsOn",
    "activity cycle",
  );
  expectInvalid(
    () =>
      createPlan({
        id: "plan-1",
        projectId: "project-1",
        revision: revision({
          activities: [activity("a1"), activity("a1")],
        }),
      }),
    "plan.revision.activities[1].id",
    "duplicate activity",
  );
});

test("plan revisions append immutably and require the expected current revision", () => {
  const first = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision({ activities: [activity("a1")] }),
  });
  const v1 = readPlanRevision(first, "rev-1");
  const v1Snapshot = JSON.stringify(v1);

  expectInvalid(
    () =>
      revisePlan(
        first,
        revision({ id: "rev-2", revision: "v2", createdAt: 2 }),
        { expectedCurrentRevisionId: "stale" },
      ),
    "options.expectedCurrentRevisionId",
    "stale expected revision",
  );
  expectInvalid(
    () =>
      revisePlan(
        first,
        revision({ id: "rev-1", revision: "v2", createdAt: 2 }),
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "revision.id",
    "duplicate revision id",
  );
  expectInvalid(
    () =>
      revisePlan(
        first,
        revision({ id: "rev-2", revision: "v1", createdAt: 2 }),
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "revision.revision",
    "duplicate revision label",
  );
  expectInvalid(
    () =>
      revisePlan(
        first,
        revision({
          id: "rev-2",
          revision: "v2",
          activities: [activity("a2")],
          createdAt: 0,
        }),
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "plan.revisions",
    "revision time regression",
  );

  const second = revisePlan(
    first,
    revision({
      id: "rev-2",
      revision: "v2",
      status: "active",
      activities: [activity("a2")],
      createdAt: 2,
    }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(second.currentRevisionId, "rev-2");
  const v2 = readPlanRevision(second, "rev-2");
  assert.equal(v2.supersedes, "rev-1");
  assert.equal(
    JSON.stringify(readPlanRevision(second, "rev-1")),
    v1Snapshot,
    "v1 must not change when v2 is appended",
  );
  assert.notEqual(readPlanRevision(second, "rev-1"), v2);
  assert.equal(readPlanRevision(second, "rev-1").activities[0]?.id, "a1");
});

test("plan asset rejects branching and non-linear revision chains", () => {
  expectInvalid(
    () =>
      createPlan({
        id: "plan-1",
        projectId: "project-1",
        revision: revision({ id: "rev-1", supersedes: "x" } as never),
      }),
    "plan.revision.supersedes",
    "input cannot set supersedes",
  );

  const first = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision(),
  });
  const v1 = readPlanRevision(first, "rev-1");
  const second = revisePlan(
    first,
    revision({ id: "rev-2", revision: "v2", createdAt: 2 }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  const v2 = readPlanRevision(second, "rev-2");
  expectInvalid(
    () =>
      parsePlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [
          v1,
          v2,
          {
            ...v2,
            id: "rev-3",
            revision: "v3",
            supersedes: "rev-1",
            createdAt: 3,
          },
        ],
        currentRevisionId: "rev-3",
      }),
    "plan.revisions",
    "branching chain",
  );
  expectInvalid(
    () =>
      parsePlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [
          v1,
          { ...v2, id: "rev-3", revision: "v3", supersedes: undefined },
        ],
        currentRevisionId: "rev-3",
      }),
    "plan.revisions",
    "two roots",
  );
});

test("project binds an exact plan revision", () => {
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision(),
  });
  const project = baseProject();
  const ref = {
    providerId: "cognitive",
    resourceType: "plan",
    resourceId: plan.id,
    revision: plan.currentRevisionId,
  };
  const bound = setCurrentPlanRef(project, ref, { at: 2 });
  assert.deepEqual(bound.currentPlanRef, ref);
  expectInvalid(
    () =>
      setCurrentPlanRef(
        project,
        { providerId: "cognitive", resourceType: "plan", resourceId: "p" },
        { at: 2 },
      ),
    "currentPlanRef.revision",
    "plan ref without exact revision",
  );
  expectInvalid(
    () =>
      setCurrentPlanRef(
        project,
        {
          providerId: "cognitive",
          resourceType: "design",
          resourceId: "d",
          revision: "r1",
        },
        { at: 2 },
      ),
    "currentPlanRef.resourceType",
    "wrong resource type",
  );
});

test("plan errors are DomainProviderError with invalid_input", () => {
  try {
    createPlan({
      id: "plan-1",
      projectId: "project-1",
      revision: revision({ status: "unknown" as never }),
    });
  } catch (error) {
    assert.ok(error instanceof DomainProviderError);
    assert.equal(error.code, "invalid_input");
    return;
  }
  assert.fail("expected invalid plan status to throw");
});

test("plan activity dependencies may form a diamond without a cycle", () => {
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision({
      activities: [
        activity("shared"),
        activity("left", ["shared"]),
        activity("right", ["shared"]),
        activity("join", ["left", "right"]),
      ],
    }),
  });
  assert.equal(currentPlanRevision(plan).activities.length, 4);
});

test("revision chains reject duplicate ids, labels, unknown links and wrong current", () => {
  const first = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision(),
  });
  const v1 = readPlanRevision(first, "rev-1");
  const second = revisePlan(
    first,
    revision({ id: "rev-2", revision: "v2", createdAt: 2 }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  const v2 = readPlanRevision(second, "rev-2");

  expectInvalid(
    () =>
      parsePlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [v1, { ...v2, id: "rev-1", revision: "v3" }],
        currentRevisionId: "rev-1",
      }),
    "plan.revisions[1].id",
    "duplicate revision id in chain",
  );
  expectInvalid(
    () =>
      parsePlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [v1, { ...v2, id: "rev-3", revision: "v1" }],
        currentRevisionId: "rev-3",
      }),
    "plan.revisions[1].revision",
    "duplicate revision label in chain",
  );
  expectInvalid(
    () =>
      parsePlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [
          v1,
          { ...v2, id: "rev-3", revision: "v3", supersedes: "missing" },
        ],
        currentRevisionId: "rev-3",
      }),
    "plan.revisions",
    "unknown supersedes link",
  );
  expectInvalid(
    () =>
      parsePlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [v1, v2],
        currentRevisionId: "rev-1",
      }),
    "plan.currentRevisionId",
    "current is not last",
  );
  expectInvalid(
    () =>
      parsePlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [
          v1,
          v2,
          { ...v2, id: "rev-3", revision: "v3", supersedes: "rev-4", createdAt: 3 },
          { ...v2, id: "rev-4", revision: "v4", supersedes: "rev-3", createdAt: 4 },
        ],
        currentRevisionId: "rev-2",
      }),
    "plan.revisions",
    "detached revision cycle",
  );
});

test("plan analysis reports dependency order, prerequisites and status counts", () => {
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: revision({
      assumptions: [
        {
          id: "a1",
          statement: "site stable",
          status: "supported",
          evidence: [evidence("site")],
        },
        {
          id: "a2",
          statement: "site unstable",
          status: "contradicted",
          evidence: [evidence("contradiction")],
        },
        {
          id: "a3",
          statement: "weather unknown",
          status: "unverified",
          evidence: [],
        },
        {
          id: "a4",
          statement: "access unknown",
          status: "unknown",
          evidence: [],
        },
      ],
      constraints: [
        {
          id: "pc1",
          kind: "resource",
          status: "unknown",
          description: "stock unknown",
          evidence: [],
        },
        {
          id: "pc2",
          kind: "spatial",
          status: "satisfied",
          description: "site fits",
          evidence: [evidence("fit")],
        },
        {
          id: "pc3",
          kind: "capability",
          status: "violated",
          description: "skill missing",
          evidence: [evidence("missing-skill")],
        },
      ],
      validation: [
        {
          id: "pv1",
          statement: "plan accepted",
          kind: "predicate",
          status: "pending",
          evidence: [],
        },
        {
          id: "pv2",
          statement: "plan reviewed",
          kind: "predicate",
          status: "satisfied",
          evidence: [evidence("review")],
        },
        {
          id: "pv3",
          statement: "budget rejected",
          kind: "predicate",
          status: "violated",
          evidence: [evidence("budget")],
        },
        {
          id: "pv4",
          statement: "access unknown",
          kind: "predicate",
          status: "unknown",
          evidence: [],
        },
      ],
      activities: [
        {
          ...activity("shared"),
          resourceRequirements: [
            {
              id: "ar1",
              resource: {
                providerId: "world",
                resourceType: "material",
                resourceId: "stone",
              },
              kind: "material",
              criticality: "required",
            },
          ],
          constraints: [
            {
              id: "ac1",
              kind: "capability",
              status: "unknown",
              description: "skill unknown",
              evidence: [],
            },
          ],
          validation: [
            {
              id: "av1",
              statement: "site ready",
              kind: "observation",
              status: "pending",
              evidence: [],
            },
          ],
        },
        {
          ...activity("join", ["shared"]),
          prerequisites: [
            {
              id: "pr1",
              from: { kind: "milestone", id: "m1" },
              to: { kind: "task", id: "join" },
              kind: "requires-resource",
              resource: {
                providerId: "world",
                resourceType: "material",
                resourceId: "stone",
              },
            },
            {
              id: "pr2",
              from: { kind: "task", id: "shared" },
              to: { kind: "task", id: "join" },
              kind: "requires-evidence",
              requiredEvidence: evidence("shared-done"),
            },
          ],
        },
      ],
    }),
  });
  const analysis = analyzePlanRevision(currentPlanRevision(plan));
  assert.deepEqual(analysis.activityOrder, ["shared", "join"]);
  assert.deepEqual(analysis.prerequisites, {
    precedes: 0,
    resource: 1,
    evidence: 1,
    state: 0,
  });
  assert.deepEqual(analysis.constraints, {
    satisfied: 1,
    violated: 1,
    unknown: 2,
  });
  assert.deepEqual(analysis.assumptions, {
    supported: 1,
    contradicted: 1,
    unverified: 1,
    unknown: 1,
  });
  assert.deepEqual(analysis.validation, {
    pending: 2,
    satisfied: 1,
    violated: 1,
    unknown: 1,
  });
  assert.equal(analysis.resourceRequirements, 1);
});

test("plan prerequisites reject task refs to unknown activities", () => {
  expectInvalid(
    () =>
      createPlan({
        id: "plan-1",
        projectId: "project-1",
        revision: revision({
          activities: [
            {
              ...activity("build"),
              prerequisites: [
                {
                  id: "pr1",
                  from: { kind: "task", id: "missing" },
                  to: { kind: "task", id: "build" },
                  kind: "requires-evidence",
                  requiredEvidence: evidence("done"),
                },
              ],
            },
          ],
        }),
      }),
    "plan.revision.activities[0].prerequisites[0].from.id",
    "unknown prerequisite task",
  );
});

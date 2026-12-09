import assert from "node:assert/strict";
import { test } from "node:test";

import {
  aggregateAssessmentStatus,
  createAssessment,
  createPlan,
  createPlanAttempt,
  createBlueprint,
  createConstructionPlan,
  currentConstructionPlanRevision,
  readConstructionPlanRevision,
  reviseConstructionPlan,
  readPlanRevision,
  revisePlan,
  type AssessmentCheck,
  type AssessmentCheckStatus,
  type CreateAssessmentInput,
} from "@ludensagent/cognitive-resources/cognition";
import { parseAssessment } from "@ludensagent/cognitive-resources/cognition/assessment/validation";
import {
  evidence,
  expectInvalid,
  progress,
} from "./cognition-test-helpers.ts";

function check(
  id: string,
  status: AssessmentCheckStatus,
  evidenceRefs: readonly ReturnType<typeof evidence>[] =
    status === "verified" || status === "not-verified" || status === "failed"
      ? [evidence(`ev-${id}`)]
      : [],
): AssessmentCheck {
  return {
    id,
    statement: `check ${id}`,
    expected: "expected",
    ...(status === "unknown" || status === "stale"
      ? {}
      : { observed: "observed" }),
    ...(status === "verified"
      ? { difference: "none" }
      : status === "not-verified" || status === "failed"
        ? { difference: "observed gap" }
        : {}),
    status,
    evidence: evidenceRefs,
    confidence: { kind: "unknown" },
  };
}

const PLAN_TARGET = {
  providerId: "cognitive",
  resourceType: "plan",
  resourceId: "plan-1",
  revision: "rev-1",
};

function assessmentInput(
  overrides: Partial<CreateAssessmentInput> = {},
): CreateAssessmentInput {
  return {
    id: "assessment-1",
    kind: "plan",
    target: PLAN_TARGET,
    summary: "compare plan to observed state",
    checks: [check("c1", "verified")],
    affectedTaskIds: [],
    confidence: { kind: "unknown" },
    at: 1,
    ...overrides,
  };
}

test("assessment status aggregation preserves unknown, stale and truncation", () => {
  const cases: readonly {
    id: string;
    statuses: readonly AssessmentCheckStatus[];
    expected: ReturnType<typeof aggregateAssessmentStatus>;
  }[] = [
    { id: "complete", statuses: ["verified", "verified"], expected: "complete" },
    { id: "partial", statuses: ["verified", "not-verified"], expected: "partial" },
    { id: "failed", statuses: ["not-verified"], expected: "failed" },
    { id: "unknown", statuses: ["unknown"], expected: "unknown" },
    { id: "stale", statuses: ["verified", "stale"], expected: "stale" },
    { id: "unsupported", statuses: ["verified", "unsupported"], expected: "unsupported" },
    { id: "unavailable", statuses: ["unavailable"], expected: "unavailable" },
    {
      id: "budget-truncated",
      statuses: ["verified", "budget-truncated"],
      expected: "budget-truncated",
    },
    { id: "blocked", statuses: ["verified", "blocked"], expected: "blocked" },
    { id: "failed wins over partial", statuses: ["failed", "verified"], expected: "failed" },
    { id: "verified plus unknown", statuses: ["verified", "unknown"], expected: "partial" },
    {
      id: "not-verified plus unknown",
      statuses: ["not-verified", "unknown"],
      expected: "unknown",
    },
  ];
  for (const entry of cases) {
    const status = aggregateAssessmentStatus(
      entry.statuses.map((status, index) => check(`c${index}`, status)),
    );
    assert.equal(status, entry.expected, entry.id);
  }
  assert.equal(aggregateAssessmentStatus([]), "unknown");
});

test("assessment creation derives status from evidence-backed checks", () => {
  const assessment = createAssessment(
    assessmentInput({
      checks: [
        {
          ...check("c1", "verified"),
          difference: "0",
          note: "observed",
        },
        check("c2", "unknown"),
        check("c3", "stale"),
      ],
      evidence: [evidence("assessment")],
      affectedTaskIds: ["t1", "t2"],
      progress: progress(1, {
        outcome: { status: "unknown", asOf: 1, evidence: [] },
      }),
    }),
  );
  assert.equal(assessment.status, "stale");
  assert.deepEqual(assessment.affectedTaskIds, ["t1", "t2"]);
  assert.equal(assessment.progress?.outcome.status, "unknown");
  assert.equal(assessment.evidence.length, 1);
  assert.equal(assessment.checks[0]?.note, "observed");
  assert.ok(Object.isFrozen(assessment));
});

test("assessment checks require evidence for verified, not-verified and failed", () => {
  for (const status of ["verified", "not-verified", "failed"] as const) {
    expectInvalid(
      () =>
        createAssessment(
          assessmentInput({ checks: [check("c1", status, [])] }),
        ),
      "assessment.checks[0].evidence",
      `${status} without evidence`,
    );
  }
  for (const status of ["unknown", "stale", "unsupported", "unavailable", "budget-truncated", "blocked"] as const) {
    const assessment = createAssessment(
      assessmentInput({ checks: [check("c1", status)] }),
    );
    assert.equal(assessment.checks[0]?.status, status);
  }
});

test("stored assessment status must match its checks", () => {
  const assessment = createAssessment(
    assessmentInput({ checks: [check("c1", "unknown")] }),
  );
  expectInvalid(
    () =>
      parseAssessment({
        ...assessment,
        status: "complete",
      }),
    "assessment.status",
    "fabricated stored status",
  );
  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({ checks: [check("c1", "verified"), check("c1", "verified")] }),
      ),
    "assessment.checks[1].id",
    "duplicate check id",
  );
  expectInvalid(
    () => createAssessment(assessmentInput({ checks: [] })),
    "assessment.checks",
    "no checks",
  );
});

test("assessment target kinds require the matching resource type", () => {
  const kinds = [
    { kind: "plan", resourceType: "plan" },
    { kind: "blueprint", resourceType: "blueprint" },
    { kind: "construction", resourceType: "construction-plan" },
    { kind: "resource", resourceType: "material" },
    { kind: "risk", resourceType: "risk" },
  ] as const;
  for (const entry of kinds) {
    const assessment = createAssessment(
      assessmentInput({
        kind: entry.kind,
        target: {
          providerId: "cognitive",
          resourceType: entry.resourceType,
          resourceId: "target-1",
          revision: "rev-1",
        },
        ...(entry.kind === "risk"
          ? {
              risk: {
                severity: "unknown" as const,
                likelihood: "unknown" as const,
                confidence: { kind: "unknown" as const },
              },
            }
          : {}),
      }),
    );
    assert.equal(assessment.kind, entry.kind);
  }
  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({
          target: {
            providerId: "cognitive",
            resourceType: "blueprint",
            resourceId: "target-1",
            revision: "rev-1",
          },
        }),
      ),
    "assessment.target.resourceType",
    "wrong target type",
  );
  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({
          target: {
            providerId: "cognitive",
            resourceType: "plan",
            resourceId: "target-1",
          },
        }),
      ),
    "assessment.target.revision",
    "unanchored target",
  );
});

test("plan attempts require an observed outcome or explicit failure state", () => {
  const attempt = createPlanAttempt({
    id: "attempt-1",
    planRef: PLAN_TARGET,
    taskId: "t1",
    status: "completed",
    evidence: [evidence("execution")],
    outcome: [evidence("wall")],
    blockers: [],
    startedAt: 1,
    completedAt: 2,
  });
  assert.equal(attempt.status, "completed");

  const constructionAttempt = createPlanAttempt({
    ...attempt,
    id: "attempt-2",
    planRef: { ...PLAN_TARGET, resourceType: "construction-plan" },
  });
  assert.equal(constructionAttempt.planRef.resourceType, "construction-plan");

  expectInvalid(
    () => createPlanAttempt({ ...attempt, outcome: [] }),
    "planAttempt.outcome",
    "completed without outcome",
  );
  expectInvalid(
    () => createPlanAttempt({ ...attempt, status: "partial", outcome: [] }),
    "planAttempt.outcome",
    "partial without outcome",
  );
  expectInvalid(
    () => createPlanAttempt({ ...attempt, status: "failed", evidence: [] }),
    "planAttempt.evidence",
    "failed without evidence",
  );
  expectInvalid(
    () => createPlanAttempt({ ...attempt, status: "blocked" }),
    "planAttempt.blockers",
    "blocked without blockers",
  );
  const blocked = createPlanAttempt({
    ...attempt,
    status: "blocked",
    blockers: [
      {
        id: "b1",
        kind: "resource",
        description: "short",
        resource: {
          providerId: "world",
          resourceType: "material",
          resourceId: "stone",
        },
        evidence: [evidence("shortage")],
      },
    ],
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.blockers[0]?.resource?.resourceId, "stone");
  const cancelled = createPlanAttempt({
    ...attempt,
    status: "cancelled",
    outcome: [],
  });
  assert.equal(cancelled.status, "cancelled");
  const withoutTask = createPlanAttempt({
    ...attempt,
    taskId: undefined,
  });
  assert.equal(withoutTask.taskId, undefined);
  const blockedWithoutEvidence = createPlanAttempt({
    ...attempt,
    status: "blocked",
    blockers: [
      {
        id: "b1",
        kind: "unknown",
        description: "unknown blocker",
        evidence: [],
      },
    ],
  });
  assert.equal(blockedWithoutEvidence.blockers[0]?.evidence.length, 0);

  expectInvalid(
    () => createPlanAttempt({ ...attempt, completedAt: 0 }),
    "planAttempt.completedAt",
    "completion before start",
  );
  expectInvalid(
    () =>
      createPlanAttempt({
        ...attempt,
        planRef: { ...PLAN_TARGET, resourceType: "blueprint" },
      }),
    "planAttempt.planRef.resourceType",
    "wrong plan ref type",
  );
  expectInvalid(
    () =>
      createPlanAttempt({
        ...attempt,
        planRef: { ...PLAN_TARGET, revision: undefined },
      }),
    "planAttempt.planRef.revision",
    "unanchored plan ref",
  );
  expectInvalid(
    () =>
      createPlanAttempt({
        ...attempt,
        blockers: [
          { id: "b1", kind: "unknown", description: "x", evidence: [] },
          { id: "b1", kind: "unknown", description: "y", evidence: [] },
        ],
      }),
    "planAttempt.blockers[1].id",
    "duplicate blocker",
  );
});

test("assessment difference is explicit and drives incremental replanning", () => {
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "draft",
      activities: [
        {
          id: "a1",
          objective: "build",
          dependsOn: [],
          resourceRequirements: [],
          constraints: [],
          validation: [],
        },
      ],
      createdAt: 1,
    },
  });
  const assessment = createAssessment(
    assessmentInput({
      target: {
        providerId: "cognitive",
        resourceType: "plan",
        resourceId: plan.id,
        revision: "rev-1",
      },
      checks: [
        {
          ...check("c1", "verified"),
          difference: "14 of 16 wall segments observed",
        },
        check("c2", "not-verified"),
      ],
      affectedTaskIds: ["a1"],
    }),
  );
  assert.equal(
    assessment.checks[0]?.difference,
    "14 of 16 wall segments observed",
  );
  assert.deepEqual(assessment.affectedTaskIds, ["a1"]);

  const v1Snapshot = JSON.stringify(readPlanRevision(plan, "rev-1"));
  const replanned = revisePlan(
    plan,
    {
      id: "rev-2",
      revision: "v2",
      status: "active",
      activities: [
        {
          id: "a1",
          objective: "build remainder",
          dependsOn: [],
          resourceRequirements: [],
          constraints: [],
          validation: [],
        },
      ],
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(replanned.currentRevisionId, "rev-2");
  assert.equal(
    JSON.stringify(readPlanRevision(replanned, "rev-1")),
    v1Snapshot,
    "replanning must not overwrite v1",
  );
  assert.equal(
    readPlanRevision(replanned, "rev-2").activities[0]?.objective,
    "build remainder",
  );
});

test("observed and difference are required for observational checks", () => {
  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({
          checks: [
            {
              ...check("c1", "verified"),
              observed: undefined,
            },
          ],
        }),
      ),
    "assessment.checks[0].observed",
    "verified without observed",
  );
  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({
          checks: [
            {
              ...check("c1", "not-verified"),
              difference: undefined,
            },
          ],
        }),
      ),
    "assessment.checks[0].difference",
    "not-verified without difference",
  );
  const withObservedAt = createAssessment(
    assessmentInput({
      checks: [
        {
          ...check("c1", "verified"),
          observedAt: 5,
        },
      ],
    }),
  );
  assert.equal(withObservedAt.checks[0]?.observedAt, 5);
});

test("risk assessments carry severity, likelihood and mitigation", () => {
  const risk = createAssessment(
    assessmentInput({
      kind: "risk",
      target: {
        providerId: "cognitive",
        resourceType: "risk",
        resourceId: "risk-1",
      },
      checks: [check("c1", "verified")],
      risk: {
        severity: "medium",
        likelihood: "low",
        mitigation: "monitor",
        confidence: { kind: "numeric", value: 0.5 },
      },
    }),
  );
  assert.equal(risk.risk?.severity, "medium");
  assert.equal(risk.risk?.mitigation, "monitor");

  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({
          kind: "risk",
          target: {
            providerId: "cognitive",
            resourceType: "risk",
            resourceId: "risk-1",
          },
          checks: [check("c1", "verified")],
        }),
      ),
    "assessment.risk",
    "risk without risk fields",
  );
  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({
          checks: [check("c1", "verified")],
          risk: {
            severity: "medium",
            likelihood: "low",
            confidence: { kind: "unknown" },
          },
        }),
      ),
    "assessment.risk",
    "risk on non-risk assessment",
  );
});

test("resource assessments report expected/observed shortage", () => {
  const assessment = createAssessment(
    assessmentInput({
      kind: "resource",
      target: {
        providerId: "world",
        resourceType: "material",
        resourceId: "stone",
      },
      checks: [
        {
          ...check("c1", "failed"),
          statement: "stone available",
          expected: "10 stone",
          observed: "4 stone",
          difference: "6 stone short",
        },
      ],
    }),
  );
  assert.equal(assessment.status, "failed");
  assert.equal(assessment.target.revision, undefined);
  assert.equal(assessment.checks[0]?.difference, "6 stone short");
});

test("construction assessment supports incremental replanning without overwriting v1", () => {
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "build" },
      components: [],
      relations: [],
      constraints: [],
      validation: [],
      representation: { kind: "topological", nodes: [] },
      provenance: {
        recordedAt: 1,
        requirementIds: [],
        spatialRefs: [],
        knowledgeRefs: [],
        evidence: [],
      },
      createdAt: 1,
    },
  });
  const plan = createConstructionPlan({
    id: "construction-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      blueprint,
      blueprintRef: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: blueprint.id,
        revision: "rev-1",
      },
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      tasks: [{ id: "t1", phaseId: "phase-1", objective: "do it" }],
      resourceFacts: [],
      createdAt: 1,
    },
  });
  const assessment = createAssessment(
    assessmentInput({
      kind: "construction",
      target: {
        providerId: "cognitive",
        resourceType: "construction-plan",
        resourceId: plan.id,
        revision: "rev-1",
      },
      checks: [check("c1", "not-verified")],
      affectedTaskIds: ["t1"],
    }),
  );
  assert.deepEqual(assessment.affectedTaskIds, ["t1"]);

  const v1Snapshot = JSON.stringify(
    readConstructionPlanRevision(plan, "rev-1"),
  );
  const replanned = reviseConstructionPlan(
    plan,
    {
      id: "rev-2",
      revision: "v2",
      blueprint,
      blueprintRef: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: blueprint.id,
        revision: "rev-1",
      },
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      tasks: [{ id: "t2", phaseId: "phase-1", objective: "do remainder" }],
      resourceFacts: [],
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(currentConstructionPlanRevision(replanned).id, "rev-2");
  assert.equal(
    JSON.stringify(readConstructionPlanRevision(replanned, "rev-1")),
    v1Snapshot,
    "construction replanning must not overwrite v1",
  );
});

test("affected task ids are limited to plan and construction assessments", () => {
  expectInvalid(
    () =>
      createAssessment(
        assessmentInput({
          kind: "blueprint",
          target: {
            providerId: "cognitive",
            resourceType: "blueprint",
            resourceId: "blueprint-1",
            revision: "rev-1",
          },
          checks: [check("c1", "verified")],
          affectedTaskIds: ["t1"],
        }),
      ),
    "assessment.affectedTaskIds",
    "blueprint affected task ids",
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addBlocker,
  addConstraint,
  addDependency,
  addMilestone,
  addResourceRequirement,
  closeBlocker,
  createProject,
  nextProjectStatuses,
  projectHasOpenBlockers,
  setCurrentBlueprintRef,
  transitionProject,
  updateMilestoneStatus,
  updateProjectProgress,
  type CognitiveProject,
  type Milestone,
  type ProjectConstraint,
  type ProjectDependency,
  type ProjectProgress,
} from "@ludensagent/cognitive-resources/cognition";
import {
  parseBlockerCloseOptions,
  parseCognitiveProject,
  parseMilestone,
  parseMilestoneStatusOptions,
  parseProgressMetric,
  parseProjectBlocker,
  parseProjectConstraint,
  parseProjectDependency,
  parseProjectDraft,
  parseProjectMutationOptions,
  parseProjectProgress,
  parseProjectScope,
  parseProjectTransitionOptions,
  parseQuantity,
  parseResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/validation";
import {
  SCOPE,
  baseProject,
  evidence,
  expectInvalid,
  expectNotFound,
  knownMetric,
  milestone,
  openBlocker,
  progress,
  unknownMetric,
} from "./cognition-test-helpers.ts";

test("project scope and quantity parsers validate optional fields and bounds", () => {
  const scope = parseProjectScope({
    resourceScope: SCOPE,
    tags: ["build"],
    note: "note",
  });
  assert.deepEqual(scope.tags, ["build"]);
  const scopeCases: readonly { id: string; path: string; value: unknown }[] = [
    { id: "null", path: "scope", value: null },
    { id: "unknown", path: "scope.extra", value: { resourceScope: SCOPE, extra: 1 } },
    { id: "bad scope", path: "scope.resourceScope", value: { resourceScope: {} } },
    {
      id: "duplicate tag",
      path: "scope.tags[1]",
      value: { resourceScope: SCOPE, tags: ["a", "a"] },
    },
    {
      id: "long tag",
      path: "scope.tags[0]",
      value: { resourceScope: SCOPE, tags: ["x".repeat(101)] },
    },
    {
      id: "long note",
      path: "scope.note",
      value: { resourceScope: SCOPE, note: "x".repeat(2_001) },
    },
  ];
  for (const entry of scopeCases) {
    expectInvalid(() => parseProjectScope(entry.value), entry.path, entry.id);
  }

  const quantity = parseQuantity({ value: 1.5, unit: "planks" });
  assert.deepEqual(quantity, { value: 1.5, unit: "planks" });
  const quantityCases: readonly {
    id: string;
    path: string;
    value: unknown;
  }[] = [
    { id: "null", path: "quantity", value: null },
    {
      id: "negative",
      path: "quantity.value",
      value: { value: -1, unit: "u" },
    },
    { id: "nan", path: "quantity.value", value: { value: Number.NaN, unit: "u" } },
    {
      id: "infinity",
      path: "quantity.value",
      value: { value: Number.POSITIVE_INFINITY, unit: "u" },
    },
    { id: "empty unit", path: "quantity.unit", value: { value: 1, unit: "" } },
    {
      id: "long unit",
      path: "quantity.unit",
      value: { value: 1, unit: "x".repeat(51) },
    },
    {
      id: "unknown",
      path: "quantity.extra",
      value: { value: 1, unit: "u", extra: 1 },
    },
  ];
  for (const entry of quantityCases) {
    expectInvalid(() => parseQuantity(entry.value), entry.path, entry.id);
  }
});

test("resource requirement parser validates kind, criticality and note", () => {
  const requirement = {
    id: "r1",
    resource: {
      providerId: "world",
      resourceType: "material",
      resourceId: "planks",
    },
    kind: "material",
    criticality: "required",
    quantity: { value: 10, unit: "planks" },
    note: "needed for the roof",
  };
  assert.deepEqual(parseResourceRequirement(requirement), requirement);
  const cases: readonly { id: string; path: string; value: unknown }[] = [
    { id: "unknown", path: "resourceRequirement.extra", value: { ...requirement, extra: 1 } },
    { id: "bad kind", path: "resourceRequirement.kind", value: { ...requirement, kind: "food" } },
    {
      id: "bad criticality",
      path: "resourceRequirement.criticality",
      value: { ...requirement, criticality: "maybe" },
    },
    {
      id: "bad resource",
      path: "resourceRequirement.resource.providerId",
      value: { ...requirement, resource: {} },
    },
    {
      id: "bad quantity",
      path: "resourceRequirement.quantity.value",
      value: { ...requirement, quantity: { value: -1, unit: "u" } },
    },
    {
      id: "long note",
      path: "resourceRequirement.note",
      value: { ...requirement, note: "x".repeat(2_001) },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseResourceRequirement(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("milestone parser validates optional fields and reached evidence", () => {
  const pending = parseMilestone({
    id: "m1",
    title: "wall",
    description: "first wall",
    status: "pending",
    evidence: [],
    targetAt: 10,
  });
  assert.equal(pending.targetAt, 10);

  const reached = parseMilestone(
    milestone("m2", "reached", [evidence("e1")], 5),
  );
  assert.equal(reached.reachedAt, 5);

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    { id: "unknown", path: "milestone.extra", value: { ...pending, extra: 1 } },
    {
      id: "reached without evidence",
      path: "milestone.evidence",
      value: { ...pending, status: "reached", reachedAt: 1 },
    },
    {
      id: "reached without time",
      path: "milestone.reachedAt",
      value: { ...pending, status: "reached", evidence: [evidence("e")] },
    },
    {
      id: "reachedAt on pending",
      path: "milestone.reachedAt",
      value: { ...pending, reachedAt: 1 },
    },
    {
      id: "long description",
      path: "milestone.description",
      value: { ...pending, description: "x".repeat(2_001) },
    },
    {
      id: "negative target",
      path: "milestone.targetAt",
      value: { ...pending, targetAt: -1 },
    },
  ];
  for (const entry of cases) {
    expectInvalid(() => parseMilestone(entry.value), entry.path, entry.id);
  }
});

test("dependency parser requires the prerequisite named by its kind", () => {
  const precedes: ProjectDependency = {
    id: "d0",
    from: { kind: "milestone", id: "m1" },
    to: { kind: "plan", id: "p1" },
    kind: "precedes",
  };
  assert.deepEqual(parseProjectDependency(precedes), precedes);

  const resource: ProjectDependency = {
    ...precedes,
    id: "d1",
    kind: "requires-resource",
    resource: {
      providerId: "world",
      resourceType: "material",
      resourceId: "planks",
    },
    description: "after the plan",
    evidence: [evidence("e1")],
  };
  assert.deepEqual(parseProjectDependency(resource), resource);

  const requiredEvidence: ProjectDependency = {
    ...precedes,
    id: "d2",
    kind: "requires-evidence",
    requiredEvidence: evidence("required"),
  };
  assert.deepEqual(
    parseProjectDependency(requiredEvidence),
    requiredEvidence,
  );

  const requiredState: ProjectDependency = {
    ...precedes,
    id: "d3",
    kind: "requires-state",
    requiredState: {
      providerId: "world",
      resourceType: "state",
      resourceId: "site-ready",
    },
  };
  assert.deepEqual(parseProjectDependency(requiredState), requiredState);

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    {
      id: "self",
      path: "dependency.to",
      value: {
        ...precedes,
        to: { kind: "milestone", id: "m1" },
      },
    },
    {
      id: "bad kind",
      path: "dependency.kind",
      value: { ...precedes, kind: "blocks" },
    },
    {
      id: "bad node kind",
      path: "dependency.from.kind",
      value: { ...precedes, from: { kind: "project", id: "m1" } },
    },
    {
      id: "bad evidence",
      path: "dependency.evidence[0].id",
      value: { ...precedes, evidence: [{}] },
    },
    {
      id: "long description",
      path: "dependency.description",
      value: { ...precedes, description: "x".repeat(2_001) },
    },
    {
      id: "resource missing",
      path: "dependency.resource",
      value: { ...precedes, kind: "requires-resource" },
    },
    {
      id: "evidence missing",
      path: "dependency.requiredEvidence",
      value: { ...precedes, kind: "requires-evidence" },
    },
    {
      id: "state missing",
      path: "dependency.requiredState",
      value: { ...precedes, kind: "requires-state" },
    },
    {
      id: "extra prerequisite",
      path: "dependency.requiredEvidence",
      value: { ...resource, requiredEvidence: evidence("x") },
    },
    {
      id: "precedes with prerequisite",
      path: "dependency.resource",
      value: {
        ...precedes,
        resource: {
          providerId: "world",
          resourceType: "material",
          resourceId: "planks",
        },
      },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseProjectDependency(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("constraint parser requires evidence unless unknown", () => {
  const unknown: ProjectConstraint = {
    id: "c1",
    kind: "spatial",
    status: "unknown",
    description: "terrain stability unknown",
    evidence: [],
  };
  assert.deepEqual(parseProjectConstraint(unknown), unknown);
  assert.deepEqual(
    parseProjectConstraint({ ...unknown, evidence: [evidence("e1")] }),
    { ...unknown, evidence: [evidence("e1")] },
  );
  const cases: readonly { id: string; path: string; value: unknown }[] = [
    {
      id: "satisfied without evidence",
      path: "constraint.evidence",
      value: { ...unknown, status: "satisfied" },
    },
    {
      id: "violated without evidence",
      path: "constraint.evidence",
      value: { ...unknown, status: "violated" },
    },
    {
      id: "bad kind",
      path: "constraint.kind",
      value: { ...unknown, kind: "weather" },
    },
    {
      id: "long description",
      path: "constraint.description",
      value: { ...unknown, description: "x".repeat(2_001) },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseProjectConstraint(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("blocker parser validates open and closed states", () => {
  const open = parseProjectBlocker(openBlocker("b1", 2));
  assert.equal(open.status, "open");
  const resolved = parseProjectBlocker({
    ...openBlocker("b2", 2),
    status: "resolved",
    evidence: [evidence("e1")],
    resolvedAt: 3,
  });
  assert.equal(resolved.resolvedAt, 3);

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    {
      id: "open with resolvedAt",
      path: "blocker.resolvedAt",
      value: { ...openBlocker(), resolvedAt: 2 },
    },
    {
      id: "resolved without evidence",
      path: "blocker.evidence",
      value: {
        ...openBlocker(),
        status: "resolved",
        resolvedAt: 2,
      },
    },
    {
      id: "resolved without time",
      path: "blocker.resolvedAt",
      value: {
        ...openBlocker(),
        status: "resolved",
        evidence: [evidence("e1")],
      },
    },
    {
      id: "resolved before open",
      path: "blocker.resolvedAt",
      value: {
        ...openBlocker("b", 5),
        status: "resolved",
        evidence: [evidence("e1")],
        resolvedAt: 4,
      },
    },
    {
      id: "bad kind",
      path: "blocker.kind",
      value: { ...openBlocker(), kind: "weather" },
    },
    {
      id: "long description",
      path: "blocker.description",
      value: { ...openBlocker(), description: "x".repeat(2_001) },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseProjectBlocker(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("progress parsers keep unknown distinct from zero", () => {
  const unknown = parseProgressMetric(unknownMetric(2));
  assert.deepEqual(unknown, { status: "unknown", asOf: 2, evidence: [] });

  const fractional = parseProgressMetric({
    status: "known",
    value: 0.5,
    total: 1,
    unit: "fraction",
    asOf: 2,
    evidence: [evidence("e1")],
  });
  assert.equal(fractional.status, "known");

  const zero = parseProgressMetric({
    status: "known",
    value: 0,
    total: 0,
    asOf: 1,
    evidence: [],
  });
  assert.equal(zero.status, "known");

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    {
      id: "unknown with value",
      path: "metric.value",
      value: { ...unknownMetric(), value: 0 },
    },
    {
      id: "missing status",
      path: "metric.status",
      value: { value: 0, total: 0, asOf: 1, evidence: [] },
    },
    {
      id: "value over total",
      path: "metric.value",
      value: {
        status: "known",
        value: 2,
        total: 1,
        asOf: 1,
        evidence: [evidence("e")],
      },
    },
    {
      id: "non-zero without evidence",
      path: "metric.evidence",
      value: { status: "known", value: 1, total: 2, asOf: 1, evidence: [] },
    },
    {
      id: "nan",
      path: "metric.value",
      value: {
        status: "known",
        value: Number.NaN,
        total: 1,
        asOf: 1,
        evidence: [evidence("e")],
      },
    },
    {
      id: "infinity",
      path: "metric.total",
      value: {
        status: "known",
        value: 0,
        total: Number.POSITIVE_INFINITY,
        asOf: 1,
        evidence: [],
      },
    },
    {
      id: "negative time",
      path: "metric.asOf",
      value: { status: "unknown", asOf: -1, evidence: [] },
    },
    {
      id: "long unit",
      path: "metric.unit",
      value: {
        status: "known",
        value: 0,
        total: 0,
        unit: "x".repeat(51),
        asOf: 1,
        evidence: [],
      },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseProgressMetric(entry.value),
      entry.path,
      entry.id,
    );
  }

  const parsedProgress = parseProjectProgress(progress());
  assert.equal(parsedProgress.outcome.status, "unknown");
  expectInvalid(
    () => parseProjectProgress({ activity: unknownMetric() }),
    "progress.coverage",
    "missing coverage",
  );
});

test("project draft defaults to unknown progress and validates creation time", () => {
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: SCOPE },
    at: 5,
  });
  assert.deepEqual(project.milestones, []);
  assert.deepEqual(project.dependencies, []);
  assert.deepEqual(project.resourceRequirements, []);
  assert.deepEqual(project.constraints, []);
  assert.deepEqual(project.blockers, []);
  assert.deepEqual(project.evidence, []);
  assert.equal(project.progress.activity.status, "unknown");
  assert.equal(project.progress.activity.asOf, 5);
  assert.equal(project.status, "draft");
  assert.equal(project.currentPlanRef, undefined);
  assert.equal(project.goalRef, undefined);

  const withRefs = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: SCOPE },
    goalRef: { providerId: "mind", resourceType: "goal", resourceId: "g1" },
    currentPlanRef: {
      providerId: "cognitive",
      resourceType: "plan",
      resourceId: "p1",
      revision: "rev-1",
    },
    at: 5,
  });
  assert.equal(withRefs.goalRef?.resourceId, "g1");
  assert.equal(withRefs.currentPlanRef?.resourceId, "p1");

  expectInvalid(
    () =>
      createProject({
        id: "project-1",
        title: "x",
        scope: { resourceScope: SCOPE },
        at: -1,
      }),
    "project.at",
    "negative creation time",
  );
  expectInvalid(
    () =>
      parseProjectDraft({
        id: "project-1",
        title: "x",
        scope: { resourceScope: SCOPE },
        status: "active",
        at: 1,
      }),
    "project.status",
    "sender-supplied status",
  );
});

test("mutation and close option parsers validate shapes", () => {
  assert.deepEqual(parseProjectMutationOptions({ at: 1 }), { at: 1 });
  expectInvalid(
    () => parseProjectMutationOptions({ at: 1, extra: true }),
    "options.extra",
    "mutation unknown field",
  );
  expectInvalid(
    () => parseProjectMutationOptions({ at: -1 }),
    "options.at",
    "mutation negative time",
  );

  const transition = parseProjectTransitionOptions({
    at: 2,
    evidence: [evidence("e1")],
  });
  assert.equal(transition.evidence?.length, 1);
  expectInvalid(
    () =>
      parseProjectTransitionOptions({
        at: 2,
        evidence: [{}],
      }),
    "options.evidence[0].id",
    "transition evidence",
  );

  assert.deepEqual(parseMilestoneStatusOptions({ at: 2 }), { at: 2 });
  expectInvalid(
    () => parseMilestoneStatusOptions({ at: 2, extra: 1 }),
    "options.extra",
    "milestone option",
  );

  const close = parseBlockerCloseOptions({
    at: 3,
    status: "resolved",
    evidence: [evidence("e1")],
  });
  assert.equal(close.status, "resolved");
  expectInvalid(
    () =>
      parseBlockerCloseOptions({
        at: 3,
        status: "open",
        evidence: [evidence("e1")],
      }),
    "options.status",
    "close open status",
  );
  expectInvalid(
    () =>
      parseBlockerCloseOptions({
        at: 3,
        status: "resolved",
        evidence: [],
      }),
    "options.evidence",
    "close without evidence",
  );
  expectInvalid(
    () =>
      parseBlockerCloseOptions({
        at: -1,
        status: "resolved",
        evidence: [evidence("e1")],
      }),
    "options.at",
    "close negative time",
  );
});

test("requirement and constraint mutations reject duplicates and not-found ids", () => {
  const project = baseProject();
  const requirement = {
    id: "r1",
    resource: { providerId: "world", resourceType: "material", resourceId: "planks" },
    kind: "material" as const,
    criticality: "required" as const,
  };
  const withRequirement = addResourceRequirement(project, requirement, { at: 2 });
  assert.equal(withRequirement.resourceRequirements.length, 1);
  expectInvalid(
    () => addResourceRequirement(withRequirement, requirement, { at: 3 }),
    "resourceRequirement.id",
    "duplicate requirement",
  );

  const constraint: ProjectConstraint = {
    id: "c1",
    kind: "resource",
    status: "unknown",
    description: "stock unknown",
    evidence: [],
  };
  const withConstraint = addConstraint(project, constraint, { at: 2 });
  assert.equal(withConstraint.constraints.length, 1);
  expectInvalid(
    () => addConstraint(withConstraint, constraint, { at: 3 }),
    "constraint.id",
    "duplicate constraint",
  );

  expectNotFound(
    () => updateMilestoneStatus(project, "missing", "pending", { at: 2 }),
    "missing milestone",
  );
  expectNotFound(
    () => closeBlocker(project, "missing", {
      at: 2,
      status: "resolved",
      evidence: [evidence("e")],
    }),
    "missing blocker",
  );
});

test("project transitions enforce legal states and new completion evidence", () => {
  const active = transitionProject(baseProject(), "active", { at: 2 });
  assert.equal(active.status, "active");
  const paused = transitionProject(active, "paused", { at: 3 });
  assert.equal(paused.status, "paused");
  const resumed = transitionProject(paused, "active", { at: 4 });
  assert.equal(resumed.status, "active");
  expectInvalid(
    () => transitionProject(resumed, "draft", { at: 5 }),
    "status",
    "active to draft",
  );
  expectInvalid(
    () => transitionProject(resumed, "paused", { at: 1 }),
    "options.at",
    "time regression",
  );

  const withOldEvidence = createProject({
    id: "project-1",
    title: "x",
    scope: { resourceScope: SCOPE },
    evidence: [evidence("old")],
    at: 1,
  });
  const activeWithEvidence = transitionProject(
    withOldEvidence,
    "active",
    { at: 2 },
  );
  expectInvalid(
    () =>
      transitionProject(activeWithEvidence, "completed", {
        at: 3,
      }),
    "options.evidence",
    "completion without new evidence",
  );
  expectInvalid(
    () =>
      transitionProject(activeWithEvidence, "completed", {
        at: 3,
        evidence: [evidence("old")],
      }),
    "options.evidence",
    "completion reusing old evidence",
  );
  const completed = transitionProject(activeWithEvidence, "completed", {
    at: 3,
    evidence: [evidence("done")],
  });
  assert.equal(completed.status, "completed");
  expectInvalid(
    () => transitionProject(completed, "active", { at: 4 }),
    "status",
    "completed is terminal",
  );
  expectInvalid(
    () => transitionProject(resumed, "blocked", { at: 5 }),
    "status",
    "block without blocker",
  );
});

test("blockers are facts: closing does not auto-activate and resumption is explicit", () => {
  const active = transitionProject(baseProject(), "active", { at: 2 });
  const withBlocker = addBlocker(active, openBlocker("b1", 2), { at: 3 });
  const blocked = transitionProject(withBlocker, "blocked", { at: 4 });
  assert.equal(blocked.status, "blocked");

  const resumedWithOpen = transitionProject(blocked, "active", { at: 5 });
  assert.equal(
    resumedWithOpen.status,
    "active",
    "the Agent may explicitly resume with a known blocker",
  );

  const closed = closeBlocker(blocked, "b1", {
    at: 5,
    status: "resolved",
    evidence: [evidence("b1-resolved")],
  });
  assert.equal(closed.status, "blocked", "closing a blocker must not auto-activate");
  const resumed = transitionProject(closed, "active", { at: 6 });
  assert.equal(resumed.status, "active");
});

test("completion rejects open blockers and unfinished milestones", () => {
  const active = transitionProject(
    addMilestone(baseProject(), milestone("m1"), { at: 2 }),
    "active",
    { at: 3 },
  );
  expectInvalid(
    () =>
      transitionProject(active, "completed", {
        at: 4,
        evidence: [evidence("done")],
      }),
    "status",
    "complete with pending milestone",
  );
  expectInvalid(
    () => addMilestone(active, milestone("m1"), { at: 4 }),
    "milestone.id",
    "duplicate milestone",
  );

  const withBlocker = addBlocker(active, openBlocker("b1", 3), { at: 4 });
  expectInvalid(
    () =>
      transitionProject(withBlocker, "completed", {
        at: 5,
        evidence: [evidence("done")],
      }),
    "status",
    "complete with open blocker",
  );
});

test("milestone status updates require new evidence and merge history", () => {
  const project = addMilestone(baseProject(), milestone("m1"), { at: 2 });
  expectInvalid(
    () =>
      updateMilestoneStatus(project, "m1", "reached", {
        at: 3,
        evidence: [],
      }),
    "options.evidence",
    "reach without new evidence",
  );
  const first = updateMilestoneStatus(project, "m1", "reached", {
    at: 3,
    evidence: [evidence("e1")],
  });
  assert.equal(first.milestones[0]?.reachedAt, 3);
  expectInvalid(
    () => updateMilestoneStatus(first, "m1", "reached", { at: 4 }),
    "options.evidence",
    "re-reach without evidence",
  );
  expectInvalid(
    () =>
      updateMilestoneStatus(first, "m1", "reached", {
        at: 4,
        evidence: [evidence("e1")],
      }),
    "options.evidence",
    "re-reach reusing old evidence",
  );
  const second = updateMilestoneStatus(first, "m1", "reached", {
    at: 4,
    evidence: [evidence("e2")],
  });
  assert.deepEqual(
    second.milestones[0]?.evidence.map((entry) => entry.id),
    ["e1", "e2"],
  );
  expectInvalid(
    () =>
      updateMilestoneStatus(second, "m1", "reached", {
        at: 5,
        evidence: [evidence("e1", "different")],
      }),
    "options.evidence",
    "milestone evidence conflict",
  );
  const reopened = updateMilestoneStatus(second, "m1", "pending", {
    at: 6,
  });
  assert.equal(reopened.milestones[0]?.reachedAt, undefined);
});

test("transition evidence deduplicates and rejects conflicting ids", () => {
  const project = createProject({
    id: "project-1",
    title: "x",
    scope: { resourceScope: SCOPE },
    evidence: [evidence("e1", "same")],
    at: 1,
  });
  const active = transitionProject(project, "active", {
    at: 2,
    evidence: [evidence("e1", "same")],
  });
  assert.equal(active.evidence.length, 1);
  expectInvalid(
    () =>
      transitionProject(project, "active", {
        at: 2,
        evidence: [evidence("e1", "different")],
      }),
    "options.evidence",
    "conflicting evidence",
  );
});

test("blocker mutations reject non-open, pre-creation and duplicate blockers", () => {
  const project = baseProject();
  expectInvalid(
    () =>
      addBlocker(
        project,
        {
          ...openBlocker("b1"),
          status: "resolved",
          evidence: [evidence("e")],
          resolvedAt: 2,
        },
        { at: 3 },
      ),
    "blocker.status",
    "add resolved blocker",
  );
  expectInvalid(
    () => addBlocker(project, openBlocker("b1", 0), { at: 3 }),
    "blocker.openedAt",
    "blocker before project",
  );
  expectInvalid(
    () => addBlocker(project, openBlocker("b1", 9), { at: 3 }),
    "blocker.openedAt",
    "future blocker",
  );
  const withBlocker = addBlocker(project, openBlocker("b1", 2), { at: 3 });
  expectInvalid(
    () => addBlocker(withBlocker, openBlocker("b1", 2), { at: 4 }),
    "blocker.id",
    "duplicate blocker",
  );
  expectInvalid(
    () =>
      closeBlocker(withBlocker, "b1", {
        at: 4,
        status: "resolved",
        evidence: [],
      }),
    "options.evidence",
    "close without evidence",
  );
  const closed = closeBlocker(withBlocker, "b1", {
    at: 4,
    status: "waived",
    evidence: [evidence("waiver")],
  });
  assert.equal(closed.blockers[0]?.status, "waived");
  expectInvalid(
    () =>
      closeBlocker(closed, "b1", {
        at: 5,
        status: "resolved",
        evidence: [evidence("again")],
      }),
    "blocker.status",
    "close twice",
  );
});

test("dependency mutations reject cycles, self references and duplicates", () => {
  const project = addMilestone(
    addMilestone(baseProject(), milestone("m1"), { at: 2 }),
    milestone("m2"),
    { at: 2 },
  );
  expectInvalid(
    () =>
      addDependency(
        project,
        {
          id: "d1",
          from: { kind: "milestone", id: "m1" },
          to: { kind: "milestone", id: "m1" },
          kind: "precedes",
        },
        { at: 3 },
      ),
    "dependency.to",
    "self dependency",
  );
  const chained = addDependency(
    project,
    {
      id: "d1",
      from: { kind: "milestone", id: "m1" },
      to: { kind: "milestone", id: "m2" },
      kind: "precedes",
    },
    { at: 3 },
  );
  expectInvalid(
    () =>
      addDependency(
        chained,
        {
          id: "d2",
          from: { kind: "milestone", id: "m2" },
          to: { kind: "milestone", id: "m1" },
          kind: "precedes",
        },
        { at: 4 },
      ),
    "project.dependencies",
    "cycle",
  );
  expectInvalid(
    () =>
      addDependency(
        chained,
        {
          id: "d1",
          from: { kind: "milestone", id: "m1" },
          to: { kind: "plan", id: "p1" },
          kind: "precedes",
        },
        { at: 4 },
      ),
    "dependency.id",
    "duplicate dependency id",
  );
});

test("project parser rejects duplicate ids across every collection", () => {
  const base = baseProject();
  const withRequirement = addResourceRequirement(
    base,
    {
      id: "r1",
      resource: { providerId: "world", resourceType: "material", resourceId: "planks" },
      kind: "material",
      criticality: "required",
    },
    { at: 2 },
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...withRequirement,
        resourceRequirements: [
          withRequirement.resourceRequirements[0],
          withRequirement.resourceRequirements[0],
        ],
      }),
    "project.resourceRequirements[1].id",
    "duplicate requirement id",
  );

  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        milestones: [milestone("m1"), milestone("m1")],
      }),
    "project.milestones[1].id",
    "duplicate milestone id",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        goalRef: {},
      }),
    "project.goalRef.providerId",
    "invalid goal ref",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        currentPlanRef: {},
      }),
    "project.currentPlanRef.providerId",
    "invalid plan ref",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        currentPlanRef: {
          providerId: "cognitive",
          resourceType: "plan",
          resourceId: "p1",
        },
      }),
    "project.currentPlanRef.revision",
    "unanchored plan ref",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        currentPlanRef: {
          providerId: "cognitive",
          resourceType: "design",
          resourceId: "d1",
          revision: "rev-1",
        },
      }),
    "project.currentPlanRef.resourceType",
    "wrong plan ref type",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        status: "unknown",
      }),
    "project.status",
    "invalid status",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        scope: { resourceScope: {} },
      }),
    "project.scope.resourceScope",
    "invalid scope",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...base,
        updatedAt: 0,
      }),
    "project.updatedAt",
    "updatedAt before createdAt",
  );
});

test("stored completion invariants reject missing evidence and open blockers", () => {
  const completed = transitionProject(
    transitionProject(baseProject(), "active", { at: 2 }),
    "completed",
    { at: 3, evidence: [evidence("done")] },
  );
  expectInvalid(
    () => parseCognitiveProject({ ...completed, evidence: [] }),
    "project.evidence",
    "stored completion without evidence",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...completed,
        blockers: [openBlocker("b1")],
      }),
    "project.status",
    "stored completion with open blocker",
  );
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...completed,
        milestones: [milestone("m1")],
      }),
    "project.milestones",
    "stored completion with pending milestone",
  );
});

test("completed and abandoned projects reject further mutation", () => {
  const completed = transitionProject(
    transitionProject(baseProject(), "active", { at: 2 }),
    "completed",
    { at: 3, evidence: [evidence("done")] },
  );
  expectInvalid(
    () => addMilestone(completed, milestone("m2"), { at: 4 }),
    "project.status",
    "mutate completed project",
  );
  const abandoned = transitionProject(baseProject(), "abandoned", { at: 2 });
  expectInvalid(
    () => addMilestone(abandoned, milestone("m1"), { at: 3 }),
    "project.status",
    "mutate abandoned project",
  );
  expectInvalid(
    () => updateProjectProgress(abandoned, progress(2), { at: 3 }),
    "project.status",
    "update abandoned progress",
  );
});

test("progress updates accept fractional evidence-backed values", () => {
  const project = baseProject();
  const updated = updateProjectProgress(
    project,
    progress(1, {
      activity: knownMetric(1, 1, 1, [evidence("a")], "phase"),
      coverage: knownMetric(1, 0.5, 1, [evidence("c")], "fraction"),
    }),
    { at: 2 },
  );
  assert.equal(updated.progress.coverage.status, "known");
  if (updated.progress.coverage.status === "known") {
    assert.equal(updated.progress.coverage.value, 0.5);
  }
  assert.equal(updated.progress.outcome.status, "unknown");
  expectInvalid(
    () =>
      updateProjectProgress(
        project,
        progress(1, {
          activity: knownMetric(1, 1, 1, []),
        }),
        { at: 2 },
      ),
    "progress.activity.evidence",
    "activity without evidence",
  );
  expectInvalid(
    () =>
      updateProjectProgress(
        project,
        progress(1, {
          outcome: knownMetric(9, 1, 1, [evidence("future")]),
        }),
        { at: 2 },
      ),
    "progress.asOf",
    "future observation",
  );
});

test("nextProjectStatuses rejects an unknown runtime status", () => {
  expectInvalid(
    () => nextProjectStatuses("unknown" as never),
    "status",
    "unknown status",
  );
});

test("project dependencies may target plans and open blockers are reportable", () => {
  const project = createProject({
    id: "project-1",
    title: "x",
    scope: { resourceScope: SCOPE },
    milestones: [milestone("m1")],
    dependencies: [
      {
        id: "d1",
        from: { kind: "milestone", id: "m1" },
        to: { kind: "plan", id: "p1" },
        kind: "precedes",
      },
    ],
    at: 1,
  });
  assert.equal(project.dependencies.length, 1);
  assert.equal(projectHasOpenBlockers(project), false);
  const withBlocker = addBlocker(project, openBlocker("b1", 2), { at: 3 });
  assert.equal(projectHasOpenBlockers(withBlocker), true);
});

test("project parser rejects an unknown milestone dependency target", () => {
  expectInvalid(
    () =>
      parseCognitiveProject({
        ...baseProject(),
        milestones: [milestone("m1")],
        dependencies: [
          {
            id: "d1",
            from: { kind: "milestone", id: "m1" },
            to: { kind: "milestone", id: "missing" },
            kind: "precedes",
          },
        ],
      }),
    "project.dependencies[0].to.id",
    "unknown milestone dependency target",
  );
});

test("project can bind an exact blueprint revision but not an unanchored ref", () => {
  const blueprintRef = {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: "blueprint-1",
    revision: "rev-1",
  };
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: SCOPE },
    currentBlueprintRef: blueprintRef,
    at: 1,
  });
  assert.deepEqual(project.currentBlueprintRef, blueprintRef);

  expectInvalid(
    () =>
      createProject({
        id: "project-1",
        title: "Workshop",
        scope: { resourceScope: SCOPE },
        currentBlueprintRef: {
          providerId: "cognitive",
          resourceType: "blueprint",
          resourceId: "blueprint-1",
        },
        at: 1,
      }),
    "project.currentBlueprintRef.revision",
    "unanchored blueprint ref",
  );
  expectInvalid(
    () =>
      createProject({
        id: "project-1",
        title: "Workshop",
        scope: { resourceScope: SCOPE },
        currentBlueprintRef: {
          providerId: "cognitive",
          resourceType: "plan",
          resourceId: "plan-1",
          revision: "rev-1",
        },
        at: 1,
      }),
    "project.currentBlueprintRef.resourceType",
    "wrong blueprint ref type",
  );
});

test("project can explicitly update its selected blueprint revision", () => {
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: SCOPE },
    at: 1,
  });
  const updated = setCurrentBlueprintRef(
    project,
    {
      providerId: "cognitive",
      resourceType: "blueprint",
      resourceId: "blueprint-1",
      revision: "rev-2",
    },
    { at: 2 },
  );
  assert.equal(updated.currentBlueprintRef?.revision, "rev-2");
  assert.equal(updated.updatedAt, 2);
  assert.equal(project.currentBlueprintRef, undefined);
  expectInvalid(
    () =>
      setCurrentBlueprintRef(
        project,
        {
          providerId: "cognitive",
          resourceType: "blueprint",
          resourceId: "blueprint-1",
        },
        { at: 2 },
      ),
    "currentBlueprintRef.revision",
    "unanchored blueprint update",
  );
});

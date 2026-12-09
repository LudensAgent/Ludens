import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createBlueprint,
  createConstructionPlan,
  currentConstructionPlanRevision,
  readConstructionPlanRevision,
  reviseConstructionPlan,
  type Blueprint,
  type ConstructionPlanRevisionInput,
  type ConstructionTaskInput,
  type CreateConstructionPlanInput,
} from "@ludensagent/cognitive-resources/cognition";
import {
  parseConstructionPlan,
  parseConstructionTask,
  parseResourceEstimate,
  parseResourceEstimateEntry,
} from "@ludensagent/cognitive-resources/cognition/construction/validation";
import {
  evidence,
  expectInvalid,
  expectNotFound,
} from "./cognition-test-helpers.ts";

const STONE = {
  providerId: "world",
  resourceType: "material",
  resourceId: "stone",
};

const WOOD = {
  providerId: "world",
  resourceType: "material",
  resourceId: "wood",
};

function blueprint(): Blueprint {
  return createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "build a room" },
      components: [
        { id: "c1", kind: "wall", label: "north wall" },
        { id: "c2", kind: "room", label: "room" },
        { id: "c3", kind: "wall", label: "south wall" },
      ],
      relations: [],
      constraints: [],
      validation: [],
      representation: { kind: "topological", nodes: ["c1", "c2", "c3"] },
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
}

function blueprintRef() {
  return {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: "blueprint-1",
    revision: "rev-1",
  };
}

function task(
  id: string,
  overrides: Partial<ConstructionTaskInput> = {},
): ConstructionTaskInput {
  return {
    id,
    phaseId: "phase-1",
    objective: `do ${id}`,
    prerequisites: [],
    inputs: [],
    constraints: [],
    validation: [],
    capabilityRequirements: [],
    evidence: [],
    ...overrides,
  };
}

function revisionInput(
  overrides: Partial<ConstructionPlanRevisionInput> = {},
): ConstructionPlanRevisionInput {
  return {
    id: "rev-1",
    revision: "v1",
    blueprint: blueprint(),
    blueprintRef: blueprintRef(),
    phases: [{ id: "phase-1", title: "build", order: 0 }],
    tasks: [],
    resourceFacts: [],
    constraints: [],
    validation: [],
    evidence: [],
    createdAt: 2,
    ...overrides,
  };
}

function planInput(
  overrides: Partial<ConstructionPlanRevisionInput> = {},
): CreateConstructionPlanInput {
  return {
    id: "plan-1",
    projectId: "project-1",
    revision: revisionInput(overrides),
  };
}

test("construction planning aggregates materials, capabilities and shortages", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          target: { componentId: "c1" },
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 10, unit: "stone" },
            },
          ],
          capabilityRequirements: [
            {
              id: "cap1",
              capability: "build-wall",
              criticality: "required",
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
        }),
        task("t2", {
          target: { componentId: "c2" },
          inputs: [
            {
              id: "i2",
              resource: STONE,
              kind: "material",
              criticality: "optional",
              quantity: { value: 5, unit: "stone" },
            },
          ],
          capabilityRequirements: [
            {
              id: "cap2",
              capability: "build-wall",
              criticality: "optional",
            },
          ],
        }),
        task("t3", {
          prerequisites: [
            {
              id: "dep2",
              from: { kind: "task", id: "t1" },
              to: { kind: "task", id: "t3" },
              kind: "precedes",
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 8, unit: "stone" },
          committed: { value: 2, unit: "stone" },
          evidence: [evidence("stock")],
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.materialRequirements.length, 2);
  const requiredMaterial = revision.materialRequirements.find(
    (requirement) => requirement.criticality === "required",
  );
  const optionalMaterial = revision.materialRequirements.find(
    (requirement) => requirement.criticality === "optional",
  );
  assert.equal(requiredMaterial?.quantity?.value, 10);
  assert.equal(optionalMaterial?.quantity?.value, 5);
  assert.equal(revision.capabilityRequirements.length, 1);
  assert.equal(
    revision.capabilityRequirements[0]?.criticality,
    "required",
  );
  assert.equal(revision.resourceEstimate.entries.length, 2);
  const requiredEstimate = revision.resourceEstimate.entries.find(
    (entry) => entry.criticality === "required",
  );
  const optionalEstimate = revision.resourceEstimate.entries.find(
    (entry) => entry.criticality === "optional",
  );
  assert.equal(requiredEstimate?.required, 10);
  assert.equal(requiredEstimate?.available, 8);
  assert.equal(requiredEstimate?.committed, 2);
  assert.equal(requiredEstimate?.effectiveAvailable, 6);
  assert.equal(requiredEstimate?.shortage, 4);
  assert.equal(requiredEstimate?.unknown, false);
  assert.equal(optionalEstimate?.required, 5);
  assert.equal(optionalEstimate?.shortage, 0);
  assert.equal(revision.resourceEstimate.complete, true);
  assert.equal(revision.tasks[0]?.status, "blocked");
  assert.equal(revision.tasks[1]?.status, "planned");
  assert.equal(revision.tasks[2]?.status, "blocked");
  assert.equal(revision.blockers.length, 2);
  assert.equal(
    revision.blockers.filter((blocker) => blocker.kind === "dependency")
      .length,
    1,
  );
  assert.equal(revision.diagnostics.completeness, "complete");
  assert.equal(revision.diagnostics.truncated, false);
});

test("unknown resources stay unknown and do not block tasks", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: WOOD,
              kind: "material",
              criticality: "required",
              quantity: { value: 4, unit: "wood" },
            },
          ],
        }),
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.tasks[0]?.status, "planned");
  assert.equal(revision.blockers.length, 0);
  assert.equal(revision.resourceEstimate.complete, false);
  assert.deepEqual(revision.resourceEstimate.unknownEntryIds, ["estimate-0"]);
  assert.equal(revision.diagnostics.completeness, "partial");
  assert.equal(revision.diagnostics.truncated, false);
  assert.equal(
    revision.diagnostics.issues.some(
      (issue) => issue.code === "resource_unknown",
    ),
    true,
  );
});

test("unit conflicts and unknown required quantities do not become shortages", () => {
  const conflict = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 4, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 10, unit: "kg" },
          committed: { value: 0, unit: "kg" },
        },
      ],
    }),
  );
  const conflictRevision = currentConstructionPlanRevision(conflict);
  assert.equal(conflictRevision.resourceEstimate.entries[0]?.unknown, true);
  assert.equal(
    conflictRevision.resourceEstimate.entries[0]?.reason,
    "unit conflict",
  );
  assert.equal(conflictRevision.tasks[0]?.status, "planned");

  const unknownRequired = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 10, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const unknownRevision = currentConstructionPlanRevision(unknownRequired);
  assert.equal(unknownRevision.resourceEstimate.entries[0]?.unknown, true);
  assert.equal(
    unknownRevision.resourceEstimate.entries[0]?.reason,
    "required quantity unknown",
  );
  assert.equal(unknownRevision.tasks[0]?.status, "planned");
});

test("unknown material quantity propagates in either input order", () => {
  const orders = [
    {
      id: "known-first",
      first: { value: 64, unit: "stone" },
      second: undefined,
    },
    {
      id: "unknown-first",
      first: undefined,
      second: { value: 64, unit: "stone" },
    },
  ] as const;
  for (const order of orders) {
    const plan = createConstructionPlan(
      planInput({
        tasks: [
          task("t1", {
            inputs: [
              {
                id: "i1",
                resource: STONE,
                kind: "material",
                criticality: "required",
                ...(order.first === undefined
                  ? {}
                  : { quantity: order.first }),
              },
            ],
          }),
          task("t2", {
            inputs: [
              {
                id: "i2",
                resource: STONE,
                kind: "material",
                criticality: "required",
                ...(order.second === undefined
                  ? {}
                  : { quantity: order.second }),
              },
            ],
          }),
        ],
        resourceFacts: [
          {
            resource: STONE,
            status: "known",
            available: { value: 100, unit: "stone" },
            committed: { value: 0, unit: "stone" },
          },
        ],
      }),
    );
    const revision = currentConstructionPlanRevision(plan);
    assert.equal(
      revision.materialRequirements[0]?.quantity,
      undefined,
      order.id,
    );
    assert.match(
      revision.materialRequirements[0]?.note ?? "",
      /known minimum 64/,
      order.id,
    );
    assert.equal(revision.resourceEstimate.complete, false, order.id);
    assert.equal(revision.resourceEstimate.entries[0]?.unknown, true, order.id);
    assert.equal(
      revision.resourceEstimate.entries[0]?.reason,
      "required quantity unknown",
      order.id,
    );
    assert.deepEqual(
      revision.resourceEstimate.unknownEntryIds,
      ["estimate-0"],
      order.id,
    );
    assert.equal(revision.blockers.length, 0, order.id);
  }
});

test("unknown material with mixed known units omits a fake lower bound", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 4, unit: "kg" },
            },
          ],
        }),
        task("t2", {
          inputs: [
            {
              id: "i2",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 64, unit: "stone" },
            },
          ],
        }),
        task("t3", {
          inputs: [
            {
              id: "i3",
              resource: STONE,
              kind: "material",
              criticality: "required",
            },
          ],
        }),
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.materialRequirements.length, 1);
  assert.equal(revision.materialRequirements[0]?.quantity, undefined);
  assert.doesNotMatch(
    revision.materialRequirements[0]?.note ?? "",
    /known minimum/,
  );
  assert.equal(revision.resourceEstimate.entries[0]?.unknown, true);
});

test("the task budget truncates deterministically and filters dangling deps", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1"),
        task("t2", {
          prerequisites: [
            {
              id: "dep1",
              from: { kind: "task", id: "t1" },
              to: { kind: "task", id: "t2" },
              kind: "precedes",
            },
          ],
        }),
      ],
      maxTasks: 1,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.tasks.length, 1);
  assert.equal(revision.tasks[0]?.id, "t1");
  assert.equal(revision.diagnostics.truncated, true);
  assert.equal(revision.diagnostics.completeness, "partial");
  assert.equal(
    revision.diagnostics.issues.some(
      (issue) => issue.code === "budget_exhausted",
    ),
    true,
  );
  assert.equal(revision.truncation?.maxTasks, 1);
  assert.deepEqual(revision.truncation?.droppedTaskIds, ["t2"]);
  assert.deepEqual(revision.truncation?.droppedPrerequisites, []);
});

test("construction revisions append immutably", () => {
  const first = createConstructionPlan(
    planInput({
      tasks: [task("t1")],
    }),
  );
  const v1 = readConstructionPlanRevision(first, "rev-1");
  const snapshot = JSON.stringify(v1);
  expectInvalid(
    () =>
      reviseConstructionPlan(
        first,
        revisionInput({ id: "rev-2", revision: "v2", createdAt: 3 }),
        { expectedCurrentRevisionId: "stale" },
      ),
    "options.expectedCurrentRevisionId",
    "stale expected revision",
  );
  const second = reviseConstructionPlan(
    first,
    revisionInput({
      id: "rev-2",
      revision: "v2",
      tasks: [task("t2")],
      createdAt: 3,
    }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(second.currentRevisionId, "rev-2");
  assert.equal(
    JSON.stringify(readConstructionPlanRevision(second, "rev-1")),
    snapshot,
    "v1 must not change when v2 is appended",
  );
  assert.equal(
    readConstructionPlanRevision(second, "rev-2").supersedes,
    "rev-1",
  );
  expectNotFound(
    () => readConstructionPlanRevision(second, "missing"),
    "unknown construction revision",
  );
});

test("construction planning rejects invalid targets, phases, cycles and refs", () => {
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [task("t1", { target: { componentId: "missing" } })],
        }),
      ),
    "constructionPlan.revision.tasks[0].target.componentId",
    "unknown blueprint target",
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [task("t1", { phaseId: "missing" })],
        }),
      ),
    "constructionPlan.revision.tasks[0].phaseId",
    "unknown phase",
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [
            task("t1", {
              prerequisites: [
                {
                  id: "d1",
                  from: { kind: "task", id: "t2" },
                  to: { kind: "task", id: "t1" },
                  kind: "precedes",
                },
              ],
            }),
            task("t2", {
              prerequisites: [
                {
                  id: "d2",
                  from: { kind: "task", id: "t1" },
                  to: { kind: "task", id: "t2" },
                  kind: "precedes",
                },
              ],
            }),
          ],
        }),
      ),
    "constructionPlan.revision.tasks.prerequisites",
    "task dependency cycle",
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          blueprintRef: {
            ...blueprintRef(),
            revision: "rev-2",
          },
        }),
      ),
    "constructionPlan.revision.blueprintRef",
    "blueprint ref mismatch",
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          resourceFacts: [
            {
              resource: STONE,
              status: "known",
              available: { value: 1, unit: "stone" },
              committed: { value: 0, unit: "stone" },
            },
            {
              resource: STONE,
              status: "known",
              available: { value: 2, unit: "stone" },
              committed: { value: 0, unit: "stone" },
            },
          ],
        }),
      ),
    "constructionPlan.revision.resourceFacts[1].resource",
    "duplicate resource fact",
  );
});

test("explicit unknown resource facts stay unknown and reject quantities", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 4, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "unknown",
          evidence: [evidence("unknown-fact")],
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.resourceEstimate.entries[0]?.unknown, true);
  assert.equal(revision.tasks[0]?.status, "planned");

  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          resourceFacts: [
            {
              resource: STONE,
              status: "unknown",
              available: { value: 1, unit: "stone" },
              committed: { value: 0, unit: "stone" },
            },
          ],
        }),
      ),
    "constructionPlan.revision.resourceFacts[0].available",
    "unknown fact with quantity",
  );
});

test("stored resource estimates enforce unknown and derived-value invariants", () => {
  const unknownEntry = {
    id: "e1",
    criticality: "required",
    resource: STONE,
    unit: "stone",
    required: 4,
    unknown: true,
    reason: "availability unknown",
    evidence: [],
  };
  assert.equal(parseResourceEstimateEntry(unknownEntry).unknown, true);
  assert.equal(
    parseResourceEstimateEntry({
      ...unknownEntry,
      effectiveAvailable: 0,
    }).effectiveAvailable,
    0,
  );
  expectInvalid(
    () => parseResourceEstimateEntry({ ...unknownEntry, shortage: 1 }),
    "entry.shortage",
    "unknown entry with shortage",
  );

  const knownEntry = {
    id: "e1",
    criticality: "required",
    resource: STONE,
    unit: "stone",
    required: 10,
    available: 12,
    committed: 2,
    effectiveAvailable: 10,
    shortage: 0,
    unknown: false,
    evidence: [],
  };
  assert.equal(parseResourceEstimateEntry(knownEntry).shortage, 0);
  expectInvalid(
    () =>
      parseResourceEstimateEntry({
        ...knownEntry,
        unit: undefined,
      }),
    "entry.unit",
    "known entry without unit",
  );
  expectInvalid(
    () =>
      parseResourceEstimateEntry({
        ...knownEntry,
        effectiveAvailable: 11,
      }),
    "entry.effectiveAvailable",
    "effective availability mismatch",
  );
  expectInvalid(
    () =>
      parseResourceEstimateEntry({
        ...knownEntry,
        shortage: 1,
      }),
    "entry.shortage",
    "shortage mismatch",
  );
  expectInvalid(
    () =>
      parseResourceEstimate({
        entries: [unknownEntry],
        complete: true,
        unknownEntryIds: ["e1"],
      }),
    "resourceEstimate.complete",
    "complete with unknown entry",
  );
  expectInvalid(
    () =>
      parseResourceEstimate({
        entries: [],
        complete: true,
        unknownEntryIds: ["e1"],
      }),
    "resourceEstimate.unknownEntryIds",
    "unknown id mismatch",
  );
});

test("stored tasks require status and blockers to agree", () => {
  const plan = createConstructionPlan(planInput({ tasks: [task("t1")] }));
  const stored = currentConstructionPlanRevision(plan).tasks[0]!;
  expectInvalid(
    () => parseConstructionTask({ ...stored, status: "blocked" }),
    "task.status",
    "blocked without blockers",
  );
  expectInvalid(
    () =>
      parseConstructionTask({
        ...stored,
        status: "planned",
        blockers: [
          {
            id: "b1",
            taskId: "t1",
            kind: "resource",
            description: "short",
            evidence: [],
          },
        ],
      }),
    "task.status",
    "planned with blockers",
  );
});

test("stored plans reject blockers that reference unknown tasks", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 4, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 1, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  const blockers = revision.blockers.map((blocker, index) =>
    index === 0 ? { ...blocker, taskId: "missing" } : blocker,
  );
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [{ ...revision, blockers }],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].blockers[0].taskId",
    "blocker unknown task",
  );
});

test("construction planning rejects unknown dependency tasks and duplicate phase orders", () => {
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [
            task("t1", {
              prerequisites: [
                {
                  id: "d1",
                  from: { kind: "task", id: "missing" },
                  to: { kind: "task", id: "t1" },
                  kind: "precedes",
                },
              ],
            }),
          ],
        }),
      ),
    "constructionPlan.revision.tasks.prerequisites",
    "unknown prerequisite task",
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          phases: [
            { id: "p1", title: "one", order: 0 },
            { id: "p2", title: "two", order: 0 },
          ],
        }),
      ),
    "constructionPlan.revision.phases[1].order",
    "duplicate phase order",
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          blueprintRef: {
            providerId: "cognitive",
            resourceType: "blueprint",
            resourceId: "blueprint-1",
            revision: "missing",
          },
        }),
      ),
    "constructionPlan.revision.blueprintRef.revision",
    "unknown blueprint revision",
  );
});

test("truncation removes prerequisites that point at dropped tasks", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t2", {
          prerequisites: [
            {
              id: "d1",
              from: { kind: "task", id: "t3" },
              to: { kind: "task", id: "t2" },
              kind: "precedes",
            },
          ],
        }),
        task("t1"),
        task("t3"),
      ],
      maxTasks: 2,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.tasks.length, 2);
  assert.deepEqual(revision.tasks[0]?.prerequisites, []);
  assert.equal(revision.diagnostics.truncated, true);
  assert.deepEqual(revision.truncation?.droppedTaskIds, ["t3"]);
  assert.deepEqual(revision.truncation?.droppedPrerequisites, [
    { taskId: "t2", prerequisiteId: "d1", counterpartTaskId: "t3" },
  ]);
  assert.equal(revision.tasks[0]?.status, "blocked");
  assert.equal(revision.tasks[0]?.blockers[0]?.kind, "dependency");
});

test("minimal construction input uses safe defaults", () => {
  const plan = createConstructionPlan({
    id: "plan-min",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      blueprint: blueprint(),
        blueprintRef: blueprintRef(),
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      tasks: [{ id: "t1", phaseId: "phase-1", objective: "do it" }],
      resourceFacts: [],
      createdAt: 1,
    },
  });
  const revision = currentConstructionPlanRevision(plan);
  assert.deepEqual(revision.tasks[0]?.prerequisites, []);
  assert.deepEqual(revision.tasks[0]?.inputs, []);
  assert.equal(revision.tasks[0]?.status, "planned");
  assert.equal(revision.diagnostics.completeness, "complete");
});

test("construction supports non-task prerequisite refs and capability notes", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          prerequisites: [
            {
              id: "d1",
              from: { kind: "milestone", id: "m1" },
              to: { kind: "task", id: "t1" },
              kind: "requires-evidence",
              requiredEvidence: evidence("milestone"),
            },
          ],
          capabilityRequirements: [
            {
              id: "cap1",
              capability: "build-wall",
              criticality: "required",
              note: "walls",
            },
            {
              id: "cap2",
              capability: "build-wall",
              criticality: "optional",
            },
          ],
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 2, unit: "stone" },
            },
            {
              id: "i2",
              resource: STONE,
              kind: "material",
              criticality: "optional",
              quantity: { value: 3, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 10, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  const required = revision.materialRequirements.find(
    (requirement) => requirement.criticality === "required",
  );
  const optional = revision.materialRequirements.find(
    (requirement) => requirement.criticality === "optional",
  );
  assert.equal(required?.quantity?.value, 2);
  assert.equal(optional?.quantity?.value, 3);
  assert.equal(revision.capabilityRequirements[0]?.note, "walls");
  assert.equal(revision.tasks[0]?.status, "planned");
});

test("stored unknown estimate entries may omit optional quantities", () => {
  const entry = parseResourceEstimateEntry({
    id: "e1",
    criticality: "required",
    resource: STONE,
    unknown: true,
    required: 4,
    available: 2,
    committed: 1,
    effectiveAvailable: 1,
    reason: "availability unknown",
    evidence: [],
  });
  assert.equal(entry.unit, undefined);
  assert.equal(entry.unknown, true);
  const noReason = parseResourceEstimateEntry({
    id: "e2",
    criticality: "required",
    resource: STONE,
    unknown: true,
    evidence: [],
  });
  assert.equal(noReason.reason, undefined);
});

test("unblocked task prerequisites do not create blockers", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1"),
        task("t2", {
          prerequisites: [
            {
              id: "d1",
              from: { kind: "task", id: "t1" },
              to: { kind: "task", id: "t2" },
              kind: "precedes",
            },
          ],
        }),
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.tasks[0]?.status, "planned");
  assert.equal(revision.tasks[1]?.status, "planned");
  assert.equal(revision.blockers.length, 0);
});

test("aggregation merges repeated requirements and conflicting committed units", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: WOOD,
              kind: "material",
              criticality: "optional",
            },
            {
              id: "i2",
              resource: WOOD,
              kind: "material",
              criticality: "required",
            },
            {
              id: "i3",
              resource: STONE,
              kind: "material",
              criticality: "optional",
              quantity: { value: 1, unit: "stone" },
            },
            {
              id: "i4",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 2, unit: "stone" },
            },
          ],
          capabilityRequirements: [
            { id: "c1", capability: "build", criticality: "optional" },
            { id: "c2", capability: "build", criticality: "required" },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: WOOD,
          status: "known",
          available: { value: 5, unit: "wood" },
          committed: { value: 0, unit: "wood" },
        },
        {
          resource: STONE,
          status: "known",
          available: { value: 10, unit: "stone" },
          committed: { value: 2, unit: "kg" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  const wood = revision.materialRequirements.find(
    (requirement) =>
      requirement.resource.resourceId === "wood" &&
      requirement.criticality === "required",
  );
  const stone = revision.materialRequirements.find(
    (requirement) =>
      requirement.resource.resourceId === "stone" &&
      requirement.criticality === "required",
  );
  assert.equal(wood?.quantity, undefined);
  assert.equal(wood?.criticality, "required");
  assert.equal(stone?.quantity?.value, 2);
  assert.equal(revision.capabilityRequirements[0]?.criticality, "required");
  assert.equal(revision.tasks[0]?.status, "planned");
});

test("resource identity keeps revision and content hash boundaries", () => {
  const versioned = {
    ...STONE,
    revision: "r1",
    contentHash: "hash-1",
  };
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: versioned,
              kind: "material",
              criticality: "required",
              quantity: { value: 1, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: versioned,
          status: "known",
          available: { value: 2, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.resourceEstimate.entries[0]?.resource.revision, "r1");
  assert.equal(revision.resourceEstimate.entries[0]?.resource.contentHash, "hash-1");
  assert.equal(revision.resourceEstimate.entries[0]?.unknown, false);
});

test("construction input rejects mismatched blueprint identity and partial unknown facts", () => {
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          blueprintRef: {
            ...blueprintRef(),
            resourceId: "other-blueprint",
          },
        }),
      ),
    "constructionPlan.revision.blueprintRef",
    "blueprint identity mismatch",
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          resourceFacts: [
            {
              resource: STONE,
              status: "unknown",
              committed: { value: 1, unit: "stone" },
            },
          ],
        }),
      ),
    "constructionPlan.revision.resourceFacts[0].available",
    "unknown fact with committed quantity",
  );
});

test("construction propagates constraints and validation conditions", () => {
  const plan = createConstructionPlan(
    planInput({
      constraints: [
        {
          id: "pc1",
          kind: "spatial",
          status: "unknown",
          description: "site unknown",
          evidence: [],
        },
      ],
      tasks: [
        task("t1", {
          constraints: [
            {
              id: "tc1",
              kind: "capability",
              status: "unknown",
              description: "skill unknown",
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
        }),
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.constraints[0]?.kind, "spatial");
  assert.equal(revision.tasks[0]?.constraints[0]?.kind, "capability");
  assert.equal(revision.tasks[0]?.validation[0]?.status, "pending");

  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [
            task("t1", {
              validation: [
                {
                  id: "v1",
                  statement: "wall exists",
                  kind: "observation",
                  status: "satisfied",
                  evidence: [],
                },
              ],
            }),
          ],
        }),
      ),
    "constructionPlan.revision.tasks[0].validation[0].evidence",
    "satisfied validation without evidence",
  );
});

test("construction rejects decompositions above the derived aggregate limit", () => {
  const makeInputs = (offset: number) =>
    Array.from({ length: 200 }, (_, index) => ({
      id: `i-${offset + index}`,
      resource: {
        providerId: "world",
        resourceType: "material",
        resourceId: `material-${offset + index}`,
      },
      kind: "material" as const,
      criticality: "required" as const,
      quantity: { value: 1, unit: "unit" },
    }));
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [
            task("t1", { inputs: makeInputs(0) }),
            task("t2", { inputs: makeInputs(200) }),
          ],
        }),
      ),
    "revision.tasks",
    "derived aggregate limit",
  );
});

test("task prerequisites must reference the owning task", () => {
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [
            task("t1", {
              prerequisites: [
                {
                  id: "d1",
                  from: { kind: "task", id: "t3" },
                  to: { kind: "task", id: "t2" },
                  kind: "precedes",
                },
              ],
            }),
            task("t2"),
            task("t3"),
          ],
        }),
      ),
    "constructionPlan.revision.tasks[0].prerequisites[0].to",
    "prerequisite to another task",
  );
});

test("known resource facts require an explicit committed amount and bounded maxTasks", () => {
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          resourceFacts: [
            {
              resource: STONE,
              status: "known",
              available: { value: 1, unit: "stone" },
            },
          ],
        }),
      ),
    "constructionPlan.revision.resourceFacts[0].committed",
    "missing committed amount",
  );
  expectInvalid(
    () => createConstructionPlan(planInput({ maxTasks: 4_097 })),
    "constructionPlan.revision.maxTasks",
    "maxTasks above ceiling",
  );
});

test("stored truncation must match truncated diagnostics", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [task("t1"), task("t2")],
      maxTasks: 1,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [{ ...revision, truncation: undefined }],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation",
    "missing truncation metadata",
  );
});

test("the same material from multiple tasks shares one aggregate group", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 1, unit: "stone" },
            },
          ],
        }),
        task("t2", {
          inputs: [
            {
              id: "i2",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 2, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 10, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.materialRequirements.length, 1);
  assert.equal(revision.materialRequirements[0]?.quantity?.value, 3);
});

test("construction rejects plans above the blocker limit", () => {
  const tasks = Array.from({ length: 130 }, (_, index) =>
    task(`t${index}`, {
      inputs: [
        {
          id: `stone-${index}`,
          resource: STONE,
          kind: "material",
          criticality: "required",
          quantity: { value: 1, unit: "stone" },
        },
        {
          id: `wood-${index}`,
          resource: WOOD,
          kind: "material",
          criticality: "required",
          quantity: { value: 1, unit: "wood" },
        },
      ],
    }),
  );
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks,
          resourceFacts: [
            {
              resource: STONE,
              status: "known",
              available: { value: 0, unit: "stone" },
              committed: { value: 0, unit: "stone" },
            },
            {
              resource: WOOD,
              status: "known",
              available: { value: 0, unit: "wood" },
              committed: { value: 0, unit: "wood" },
            },
          ],
        }),
      ),
    "revision.tasks",
    "blocker limit",
  );
});

test("resource identity distinguishes same id with different revisions", () => {
  const v1 = { ...STONE, revision: "r1" };
  const v2 = { ...STONE, revision: "r2" };
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: v1,
              kind: "material",
              criticality: "required",
              quantity: { value: 1, unit: "stone" },
            },
          ],
        }),
        task("t2", {
          inputs: [
            {
              id: "i2",
              resource: v2,
              kind: "material",
              criticality: "required",
              quantity: { value: 1, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: v1,
          status: "known",
          available: { value: 2, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.resourceEstimate.entries.length, 2);
  const unknown = revision.resourceEstimate.entries.find(
    (entry) => entry.resource.revision === "r2",
  );
  assert.equal(unknown?.unknown, true);
  assert.deepEqual(revision.resourceEstimate.unknownEntryIds, [
    unknown?.id,
  ]);
});

test("resource identity cannot collide through delimiter characters", () => {
  const left = {
    providerId: "a|b",
    resourceType: "c",
    resourceId: "r",
  };
  const right = {
    providerId: "a",
    resourceType: "b|c",
    resourceId: "r",
  };
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: left,
              kind: "material",
              criticality: "required",
              quantity: { value: 1, unit: "unit" },
            },
            {
              id: "i2",
              resource: right,
              kind: "material",
              criticality: "required",
              quantity: { value: 1, unit: "unit" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: left,
          status: "known",
          available: { value: 2, unit: "unit" },
          committed: { value: 0, unit: "unit" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.resourceEstimate.entries.length, 2);
  const rightEntry = revision.resourceEstimate.entries.find(
    (entry) => entry.resource.providerId === "a",
  );
  assert.equal(rightEntry?.unknown, true);
});

test("optional shortage is reported but does not block", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "optional",
              quantity: { value: 5, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 2, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.resourceEstimate.entries[0]?.criticality, "optional");
  assert.equal(revision.resourceEstimate.entries[0]?.shortage, 3);
  assert.equal(revision.tasks[0]?.status, "planned");
  assert.equal(revision.blockers.length, 0);
});

test("unknown entry ids are compared element-wise, not by delimiter join", () => {
  expectInvalid(
    () =>
      parseResourceEstimate({
        entries: [
          {
            id: "a|b",
            criticality: "required",
            resource: STONE,
            unknown: true,
            evidence: [],
          },
        ],
        complete: false,
        unknownEntryIds: ["a", "b"],
      }),
    "resourceEstimate.unknownEntryIds",
    "delimiter bypass",
  );
});

test("stored plans reject divergent blocker summaries", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 5, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 0, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [
          {
            ...revision,
            blockers: revision.blockers.map((blocker) => ({
              ...blocker,
              description: "tampered",
            })),
          },
        ],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].blockers",
    "divergent blocker summary",
  );
});

test("stored truncation metadata must match retained tasks", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          prerequisites: [
            {
              id: "retained-prereq",
              from: { kind: "task", id: "t2" },
              to: { kind: "task", id: "t1" },
              kind: "precedes",
            },
          ],
        }),
        task("t2"),
        task("t3"),
      ],
      maxTasks: 2,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  const withDroppedRetained = {
    ...revision,
    truncation: {
      ...revision.truncation!,
      droppedPrerequisites: [
        {
          taskId: "t1",
          prerequisiteId: "retained-prereq",
          counterpartTaskId: "t3",
        },
      ],
    },
  };
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [withDroppedRetained],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation.droppedPrerequisites[0].prerequisiteId",
    "retained prerequisite marked dropped",
  );
  const withEmptyDropped = {
    ...revision,
    truncation: {
      ...revision.truncation!,
      droppedTaskIds: [],
    },
  };
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [withEmptyDropped],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation.droppedTaskIds",
    "empty dropped task list",
  );
  const withDuplicatePair = {
    ...revision,
    truncation: {
      ...revision.truncation!,
      droppedPrerequisites: [
        {
          taskId: "t1",
          prerequisiteId: "retained-prereq",
          counterpartTaskId: "t3",
        },
        {
          taskId: "t1",
          prerequisiteId: "retained-prereq",
          counterpartTaskId: "t3",
        },
      ],
    },
  };
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [withDuplicatePair],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation.droppedPrerequisites[1]",
    "duplicate dropped pair",
  );
  const withUnknownTask = {
    ...revision,
    truncation: {
      ...revision.truncation!,
      droppedPrerequisites: [
        {
          taskId: "missing",
          prerequisiteId: "x",
          counterpartTaskId: "t3",
        },
      ],
    },
  };
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [withUnknownTask],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation.droppedPrerequisites[0].taskId",
    "unknown dropped task",
  );
  const withWrongMaxTasks = {
    ...revision,
    truncation: {
      ...revision.truncation!,
      maxTasks: 1,
    },
  };
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [withWrongMaxTasks],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation.maxTasks",
    "wrong retained task count",
  );
  const withWrongDroppedTask = {
    ...revision,
    truncation: {
      ...revision.truncation!,
      droppedTaskIds: ["t1"],
    },
  };
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [withWrongDroppedTask],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation.droppedTaskIds",
    "retained task marked dropped",
  );
});

test("truncation scopes duplicate prerequisite ids by task", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          prerequisites: [
            {
              id: "dup",
              from: { kind: "task", id: "t3" },
              to: { kind: "task", id: "t1" },
              kind: "precedes",
            },
          ],
        }),
        task("t2", {
          prerequisites: [
            {
              id: "dup",
              from: { kind: "task", id: "t4" },
              to: { kind: "task", id: "t2" },
              kind: "precedes",
            },
          ],
        }),
        task("t3"),
        task("t4"),
      ],
      maxTasks: 2,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.deepEqual(revision.truncation?.droppedPrerequisites, [
    { taskId: "t1", prerequisiteId: "dup", counterpartTaskId: "t3" },
    { taskId: "t2", prerequisiteId: "dup", counterpartTaskId: "t4" },
  ]);
  assert.equal(revision.tasks[0]?.status, "blocked");
  assert.equal(revision.tasks[1]?.status, "blocked");
});

test("truncation pair keys do not collide across arbitrary task ids", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("a\u0000b", {
          prerequisites: [
            {
              id: "c",
              from: { kind: "task", id: "t3" },
              to: { kind: "task", id: "a\u0000b" },
              kind: "precedes",
            },
          ],
        }),
        task("a", {
          prerequisites: [
            {
              id: "b\u0000c",
              from: { kind: "task", id: "t4" },
              to: { kind: "task", id: "a" },
              kind: "precedes",
            },
          ],
        }),
        task("t3"),
        task("t4"),
      ],
      maxTasks: 2,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.truncation?.droppedPrerequisites.length, 2);
  assert.deepEqual(
    revision.truncation?.droppedPrerequisites.map(
      (pair) => pair.counterpartTaskId,
    ),
    ["t3", "t4"],
  );
});

test("stored task blockers must belong to the owning task", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t1", {
          inputs: [
            {
              id: "i1",
              resource: STONE,
              kind: "material",
              criticality: "required",
              quantity: { value: 5, unit: "stone" },
            },
          ],
        }),
      ],
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 0, unit: "stone" },
          committed: { value: 0, unit: "stone" },
        },
      ],
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  const tasks = revision.tasks.map((entry) => ({
    ...entry,
    blockers: entry.blockers.map((blocker) => ({
      ...blocker,
      taskId: "missing",
    })),
  }));
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [{ ...revision, tasks }],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].tasks[0].blockers[0].taskId",
    "misattributed task blocker",
  );
});

test("construction rejects plans above the dropped-prerequisite limit", () => {
  const tasks = Array.from({ length: 130 }, (_, index) =>
    task(`t${index}`, {
      prerequisites: [
        {
          id: `p1-${index}`,
          from: { kind: "task", id: "drop-1" },
          to: { kind: "task", id: `t${index}` },
          kind: "precedes",
        },
        {
          id: `p2-${index}`,
          from: { kind: "task", id: "drop-2" },
          to: { kind: "task", id: `t${index}` },
          kind: "precedes",
        },
      ],
    }),
  );
  tasks.push(task("drop-1"), task("drop-2"));
  expectInvalid(
    () => createConstructionPlan(planInput({ tasks, maxTasks: 130 })),
    "revision.tasks",
    "dropped-prerequisite limit",
  );
});

test("dropped prerequisite counterpart must reference a dropped task", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [
        task("t2", {
          prerequisites: [
            {
              id: "d1",
              from: { kind: "task", id: "t3" },
              to: { kind: "task", id: "t2" },
              kind: "precedes",
            },
          ],
        }),
        task("t1"),
        task("t3"),
      ],
      maxTasks: 2,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  const tampered = {
    ...revision,
    truncation: {
      ...revision.truncation!,
      droppedPrerequisites: [
        {
          taskId: "t2",
          prerequisiteId: "d1",
          counterpartTaskId: "t1",
        },
      ],
    },
  };
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [tampered],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].truncation.droppedPrerequisites[0].counterpartTaskId",
    "retained counterpart",
  );
});

test("construction inputs must be material requirements", () => {
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [
            task("t1", {
              inputs: [
                {
                  id: "i1",
                  resource: STONE,
                  kind: "time",
                  criticality: "required",
                  quantity: { value: 1, unit: "hour" },
                },
              ],
            }),
          ],
        }),
      ),
    "constructionPlan.revision.tasks[0].inputs[0].kind",
    "non-material input",
  );
});

test("truncated diagnostics must report partial completeness", () => {
  const plan = createConstructionPlan(
    planInput({
      tasks: [task("t1"), task("t2")],
      maxTasks: 1,
    }),
  );
  const revision = currentConstructionPlanRevision(plan);
  expectInvalid(
    () =>
      parseConstructionPlan({
        ...plan,
        revisions: [
          {
            ...revision,
            diagnostics: {
              ...revision.diagnostics,
              completeness: "complete",
            },
          },
        ],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].diagnostics.completeness",
    "truncated but complete",
  );
});

test("material quantity sums must remain finite", () => {
  expectInvalid(
    () =>
      createConstructionPlan(
        planInput({
          tasks: [
            task("t1", {
              inputs: [
                {
                  id: "i1",
                  resource: STONE,
                  kind: "material",
                  criticality: "required",
                  quantity: { value: 1e308, unit: "stone" },
                },
                {
                  id: "i2",
                  resource: STONE,
                  kind: "material",
                  criticality: "required",
                  quantity: { value: 1e308, unit: "stone" },
                },
              ],
            }),
          ],
        }),
      ),
    "revision.tasks",
    "material sum overflow",
  );
});

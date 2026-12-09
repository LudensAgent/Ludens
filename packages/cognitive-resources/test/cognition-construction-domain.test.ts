import assert from "node:assert/strict";
import { test } from "node:test";

import {
  analyzeConstructionImpact,
  createBlueprint,
  createBlueprintExtensionRegistry,
  createConstructionPlan,
  currentConstructionPlanRevision,
  parseConstructionPlanProposal,
  planConstructionWithDomainPlanner,
  replanConstructionPlan,
  reviseBlueprint,
  type BlueprintRevisionInput,
  type Blueprint,
  type ConstructionDomainPlanner,
  type ConstructionTaskInput,
} from "@ludensagent/cognitive-resources/cognition";
import { planConstructionFromProposal } from "@ludensagent/cognitive-resources/cognition/construction/domain";
import {
  parseConstructionPlan,
  parseConstructionPlanRevision,
} from "@ludensagent/cognitive-resources/cognition/construction/validation";
import { evidence, expectInvalid } from "./cognition-test-helpers.ts";

const STONE = {
  providerId: "world",
  resourceType: "material",
  resourceId: "stone",
};
const WATER = {
  providerId: "world",
  resourceType: "material",
  resourceId: "water",
};

function blueprint(
  components = [
    { id: "c1", kind: "foundation", label: "foundation" },
    { id: "c2", kind: "wall", label: "wall" },
    { id: "c3", kind: "roof", label: "roof" },
  ],
): Blueprint {
  return createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "build a workshop" },
      components,
      relations: [],
      constraints: [],
      validation: [],
      representation: {
        kind: "topological",
        nodes: components.map((component) => component.id),
      },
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

const BLUEPRINT_REF = {
  providerId: "cognitive",
  resourceType: "blueprint",
  resourceId: "blueprint-1",
  revision: "rev-1",
};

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

function dependency(from: string, to: string) {
  return {
    id: `dep-${from}-${to}`,
    from: { kind: "task" as const, id: from },
    to: { kind: "task" as const, id: to },
    kind: "precedes" as const,
  };
}

function proposal(
  workItems: readonly ConstructionTaskInput[],
  overrides: Record<string, unknown> = {},
) {
  return {
    blueprint: blueprint(),
    blueprintRef: BLUEPRINT_REF,
    phases: [{ id: "phase-1", title: "build", order: 0 }],
    workItems,
    resourceFacts: [],
    constraints: [],
    validation: [],
    assumptions: [],
    unknowns: [],
    unsupported: [],
    evidence: [],
    ...overrides,
  };
}

function compose(
  workItems: readonly ConstructionTaskInput[],
  overrides: Record<string, unknown> = {},
) {
  return planConstructionFromProposal({
    id: "plan-1",
    projectId: "project-1",
    revisionId: "rev-1",
    revision: "v1",
    createdAt: 2,
    proposal: proposal(workItems, overrides),
  });
}

test("domain proposal composes a dependency-ordered candidate plan", () => {
  const plan = compose(
    [
      task("roof", {
        target: { componentId: "c3" },
        prerequisites: [dependency("walls", "roof")],
        inputs: [
          {
            id: "i3",
            resource: WATER,
            kind: "material",
            criticality: "required",
            quantity: { value: 3, unit: "water" },
          },
        ],
      }),
      task("walls", {
        target: { componentId: "c2" },
        prerequisites: [dependency("foundation", "walls")],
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
      task("foundation", {
        target: { componentId: "c1" },
        candidateRank: 5,
        inputs: [
          {
            id: "i1",
            resource: STONE,
            kind: "material",
            criticality: "required",
            quantity: { value: 10, unit: "stone" },
          },
        ],
        expectedEffects: [
          { id: "e1", description: "foundation is level" },
        ],
      }),
    ],
    {
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 5, unit: "stone" },
          committed: { value: 0, unit: "stone" },
          evidence: [evidence("inventory")],
        },
      ],
      constraints: [],
      validation: [],
      maxTasks: 20,
      assumptions: [
        {
          id: "a1",
          statement: "terrain is stable",
          status: "unverified",
          evidence: [],
        },
      ],
      unknowns: [
        {
          id: "u1",
          kind: "capability",
          description: "roofing skill availability is unknown",
          requiredObservations: ["check capability registry in L6"],
          affectedTaskIds: ["roof"],
          evidence: [evidence("capability-gap")],
        },
      ],
      unsupported: [
        {
          id: "s1",
          description: "ventilation layout",
          reason: "no domain rule is available",
        },
      ],
    },
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.deepEqual(revision.candidateOrder, ["foundation", "walls", "roof"]);
  assert.deepEqual(
    revision.tasks.map((entry) => entry.id),
    ["roof", "walls", "foundation"],
  );
  assert.deepEqual(revision.tasks[2]?.expectedEffects, [
    { id: "e1", description: "foundation is level" },
  ]);
  assert.equal(revision.assumptions[0]?.status, "unverified");
  assert.equal(revision.unknowns[0]?.kind, "capability");
  assert.equal(revision.unsupported[0]?.reason, "no domain rule is available");
  // Known stone shortage blocks foundation; unknown water stays unknown.
  assert.equal(
    revision.resourceEstimate.entries.find(
      (entry) => entry.resource.resourceId === "stone",
    )?.shortage,
    7,
  );
  const waterEntry = revision.resourceEstimate.entries.find(
    (entry) => entry.resource.resourceId === "water",
  );
  assert.equal(waterEntry?.unknown, true);
  assert.equal(waterEntry?.shortage, undefined);
  assert.equal(revision.resourceEstimate.complete, false);
  // Explicit unknowns/unsupported make the plan partial, not complete.
  assert.equal(revision.diagnostics.completeness, "partial");
  assert.equal(revision.diagnostics.truncated, false);
  assert.equal(revision.tasks[2]?.status, "blocked");
  assert.equal(Object.hasOwn(revision, "execute"), false);
  assert.equal(Object.hasOwn(plan, "start"), false);
});

test("domain planner seam receives context and supplies the decomposition", () => {
  let received: {
    currentStateRefs: number;
    knowledgeRefs: number;
    resourceFacts: number;
  } | undefined;
  const planner: ConstructionDomainPlanner = {
    id: "building-planner",
    domain: "generic",
    propose(request) {
      received = {
        currentStateRefs: request.currentStateRefs.length,
        knowledgeRefs: request.knowledgeRefs.length,
        resourceFacts: request.resourceFacts.length,
      };
      assert.equal(request.blueprint.id, "blueprint-1");
      return {
        phases: [{ id: "phase-1", title: "build", order: 0 }],
        workItems: [
          task("foundation", {
            target: { componentId: "c1" },
            inputs: [
              {
                id: "i1",
                resource: STONE,
                kind: "material",
                criticality: "required",
                quantity: { value: 2, unit: "stone" },
              },
            ],
          }),
          task("wall", {
            target: { componentId: "c2" },
            prerequisites: [dependency("foundation", "wall")],
          }),
        ],
        validation: [
          {
            id: "v1",
            statement: "foundation is level",
            kind: "predicate",
            status: "pending",
            evidence: [],
          },
        ],
        assumptions: [
          {
            id: "a1",
            statement: "site access is available",
            status: "unverified",
            evidence: [],
          },
        ],
        unknowns: [
          {
            id: "u1",
            kind: "spatial",
            description: "site slope is unobserved",
            requiredObservations: ["survey"],
            affectedTaskIds: ["foundation"],
          },
        ],
        unsupported: [
          {
            id: "s1",
            description: "drainage",
            reason: "no domain rule",
          },
        ],
      };
    },
  };
  const plan = planConstructionWithDomainPlanner(
    {
      id: "plan-planner",
      projectId: "project-1",
      revisionId: "rev-1",
      revision: "v1",
      createdAt: 2,
      request: {
        blueprint: blueprint(),
        blueprintRef: BLUEPRINT_REF,
        currentStateRefs: [
          { providerId: "world", resourceType: "state", resourceId: "s1" },
        ],
        knowledgeRefs: [
          { providerId: "knowledge", resourceType: "rule", resourceId: "k1" },
        ],
        resourceFacts: [
          {
            resource: STONE,
            status: "known",
            available: { value: 2, unit: "stone" },
            committed: { value: 0, unit: "stone" },
            evidence: [],
          },
        ],
        constraints: [],
        capabilitySnapshotRef: {
          providerId: "capabilities",
          resourceType: "snapshot",
          resourceId: "snap-1",
        },
        evidence: [evidence("survey")],
      },
    },
    planner,
  );
  assert.deepEqual(received, {
    currentStateRefs: 1,
    knowledgeRefs: 1,
    resourceFacts: 1,
  });
  const revision = currentConstructionPlanRevision(plan);
  assert.deepEqual(revision.candidateOrder, ["foundation", "wall"]);
  assert.equal(revision.tasks[0]?.status, "planned");
  assert.equal(revision.diagnostics.completeness, "partial");
  assert.equal(revision.unknowns[0]?.kind, "spatial");
  assert.equal(revision.validation[0]?.statement, "foundation is level");
  assert.equal(
    revision.assumptions[0]?.statement,
    "site access is available",
  );
  assert.equal(revision.unsupported[0]?.reason, "no domain rule");

  // Request context is required; omission is not silently defaulted.
  expectInvalid(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-planner",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request: {
            blueprint: blueprint(),
            blueprintRef: BLUEPRINT_REF,
            currentStateRefs: [],
            resourceFacts: [],
            constraints: [],
            evidence: [],
          },
        },
        planner,
      ),
    "planWithDomainPlanner.request.knowledgeRefs",
    "missing planner request context",
  );
  const requestBase = {
    blueprint: blueprint(),
    blueprintRef: BLUEPRINT_REF,
    currentStateRefs: [],
    resourceFacts: [],
    constraints: [],
    knowledgeRefs: [],
    evidence: [],
  };
  for (const key of [
    "blueprint",
    "blueprintRef",
    "currentStateRefs",
    "resourceFacts",
    "constraints",
    "evidence",
  ] as const) {
    const request: Record<string, unknown> = { ...requestBase };
    delete request[key];
    expectInvalid(
      () =>
        planConstructionWithDomainPlanner(
          {
            id: "plan-planner",
            projectId: "project-1",
            revisionId: "rev-1",
            revision: "v1",
            createdAt: 2,
            request,
          },
          planner,
        ),
      `planWithDomainPlanner.request.${key}`,
      `missing planner request ${key}`,
    );
  }

  // Optional capability snapshot/maxTasks may be omitted.
  const minimal = planConstructionWithDomainPlanner(
    {
      id: "plan-planner-min",
      projectId: "project-1",
      revisionId: "rev-1",
      revision: "v1",
      createdAt: 2,
      request: {
        blueprint: blueprint(),
        blueprintRef: BLUEPRINT_REF,
        currentStateRefs: [],
        resourceFacts: [],
        constraints: [],
        knowledgeRefs: [],
        evidence: [],
        maxTasks: 5,
      },
    },
    planner,
  );
  assert.equal(currentConstructionPlanRevision(minimal).tasks.length, 2);

  // A planner may omit optional plan-level output arrays.
  const lean = planConstructionWithDomainPlanner(
    {
      id: "plan-planner-lean",
      projectId: "project-1",
      revisionId: "rev-1",
      revision: "v1",
      createdAt: 2,
      request: {
        blueprint: blueprint(),
        blueprintRef: BLUEPRINT_REF,
        currentStateRefs: [],
        resourceFacts: [],
        constraints: [],
        knowledgeRefs: [],
        evidence: [],
      },
    },
    {
      id: "lean",
      domain: "generic",
      propose: () => ({
        phases: [{ id: "phase-1", title: "build", order: 0 }],
        workItems: [task("t1")],
      }),
    },
  );
  assert.deepEqual(currentConstructionPlanRevision(lean).assumptions, []);
  assert.deepEqual(currentConstructionPlanRevision(lean).unknowns, []);

  // A planner cannot smuggle unknown fields through the output seam.
  expectInvalid(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-planner-bad",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request: {
            blueprint: blueprint(),
            blueprintRef: BLUEPRINT_REF,
            currentStateRefs: [],
            resourceFacts: [],
            constraints: [],
            knowledgeRefs: [],
            evidence: [],
          },
        },
        {
          id: "bad",
          domain: "generic",
          propose: () => ({ phases: [], workItems: [], unexpected: true }),
        } as never,
      ),
    "domainPlan.unexpected",
    "planner output with an unknown field",
  );
});

test("planner domain must match the blueprint domain extension", () => {
  const domainBlueprint = createBlueprint({
    id: "blueprint-domain",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "build" },
      components: [{ id: "c1", kind: "wall", label: "wall" }],
      relations: [],
      constraints: [],
      validation: [],
      representation: { kind: "topological", nodes: ["c1"] },
      domainExtension: {
        domainId: "building",
        schemaRevision: "building-r1",
      },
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
  const ref = {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: "blueprint-domain",
    revision: "rev-1",
  };
  const request = {
    blueprint: domainBlueprint,
    blueprintRef: ref,
    currentStateRefs: [],
    resourceFacts: [],
    constraints: [],
    knowledgeRefs: [],
    evidence: [],
  };
  const matching: ConstructionDomainPlanner = {
    id: "building",
    domain: "building",
    propose: () => ({
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      workItems: [task("t1", { target: { componentId: "c1" } })],
    }),
  };
  const extensionRegistry = createBlueprintExtensionRegistry({
    validators: [
      {
        requirement: {
          kind: "domain",
          id: "building",
          schemaRevision: "building-r1",
        },
        validate: () => [],
      },
    ],
  });
  extensionRegistry.register({
    kind: "domain",
    id: "building",
    schemaRevision: "building-r1",
  });
  const plan = planConstructionWithDomainPlanner(
    {
      id: "plan-domain",
      projectId: "project-1",
      revisionId: "rev-1",
      revision: "v1",
      createdAt: 2,
      request,
    },
    matching,
    { extensionRegistry },
  );
  assert.equal(currentConstructionPlanRevision(plan).tasks.length, 1);
  assert.throws(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-domain",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request,
        },
        matching,
      ),
    (error: unknown) => {
      const typed = error as { code?: string; message?: string };
      assert.equal(typed.code, "unsupported_operation");
      assert.match(typed.message ?? "", /no extension registry/);
      return true;
    },
  );

  let mismatchedCalls = 0;
  const mismatched: ConstructionDomainPlanner = {
    ...matching,
    id: "agriculture",
    domain: "agriculture",
    propose: () => {
      mismatchedCalls += 1;
      return { phases: [], workItems: [] };
    },
  };
  assert.throws(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-domain",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request,
        },
        mismatched,
        { extensionRegistry },
      ),
    (error: unknown) => {
      const typed = error as { code?: string; message?: string };
      assert.equal(typed.code, "unsupported_operation");
      assert.match(typed.message ?? "", /does not match blueprint domain/);
      return true;
    },
  );
  assert.equal(mismatchedCalls, 0);

  const invalidRegistry = createBlueprintExtensionRegistry({
    validators: [
      {
        requirement: {
          kind: "domain",
          id: "building",
          schemaRevision: "building-r1",
        },
        validate: () => ["invalid building layout"],
      },
    ],
  });
  invalidRegistry.register({
    kind: "domain",
    id: "building",
    schemaRevision: "building-r1",
  });
  let invalidCalls = 0;
  assert.throws(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-domain",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request,
        },
        {
          ...matching,
          propose: () => {
            invalidCalls += 1;
            return { phases: [], workItems: [] };
          },
        },
        { extensionRegistry: invalidRegistry },
      ),
    (error: unknown) =>
      (error as { code?: string }).code === "unsupported_operation",
  );
  assert.equal(invalidCalls, 0);

  const applicabilityRegistry = createBlueprintExtensionRegistry({
    validators: [
      {
        requirement: {
          kind: "domain",
          id: "building",
          schemaRevision: "building-r1",
        },
        validate: () => [],
      },
    ],
  });
  applicabilityRegistry.register({
    kind: "domain",
    id: "building",
    schemaRevision: "building-r1",
    applicability: { gameId: "game-a" },
  });
  let applicableCalls = 0;
  assert.throws(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-domain",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request,
        },
        {
          ...matching,
          propose: () => {
            applicableCalls += 1;
            return { phases: [], workItems: [] };
          },
        },
        {
          extensionRegistry: applicabilityRegistry,
          validationContext: { applicability: { gameId: "game-b" } },
        },
      ),
    (error: unknown) =>
      (error as { code?: string }).code === "unsupported_operation",
  );
  assert.equal(applicableCalls, 0);
  const applicablePlan = planConstructionWithDomainPlanner(
    {
      id: "plan-domain",
      projectId: "project-1",
      revisionId: "rev-1",
      revision: "v1",
      createdAt: 2,
      request,
    },
    matching,
    {
      extensionRegistry: applicabilityRegistry,
      validationContext: { applicability: { gameId: "game-a" } },
    },
  );
  assert.equal(currentConstructionPlanRevision(applicablePlan).tasks.length, 1);

  // A domain planner is rejected for a blueprint without a domain extension.
  assert.throws(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-generic",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request: {
            blueprint: blueprint(),
            blueprintRef: BLUEPRINT_REF,
            currentStateRefs: [],
            resourceFacts: [],
            constraints: [],
            knowledgeRefs: [],
            evidence: [],
          },
        },
        matching,
      ),
    (error: unknown) => {
      const typed = error as { code?: string; message?: string };
      assert.equal(typed.code, "unsupported_operation");
      assert.match(typed.message ?? "", /without a domain extension/);
      return true;
    },
  );

  // Deep-import assembly cannot bypass the gate for an extension blueprint.
  assert.throws(
    () =>
      planConstructionFromProposal({
        id: "plan-direct",
        projectId: "project-1",
        revisionId: "rev-1",
        revision: "v1",
        createdAt: 2,
        proposal: {
          blueprint: domainBlueprint,
          blueprintRef: ref,
          phases: [{ id: "phase-1", title: "build", order: 0 }],
          workItems: [task("t1", { target: { componentId: "c1" } })],
          resourceFacts: [],
        },
      }),
    (error: unknown) => {
      const typed = error as { code?: string; message?: string };
      assert.equal(typed.code, "unsupported_operation");
      assert.match(typed.message ?? "", /validated Extension Gate/);
      return true;
    },
  );

  // A forged-looking ticket cannot satisfy the private symbol identity.
  assert.throws(
    () =>
      planConstructionFromProposal(
        {
          id: "plan-direct",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          proposal: {
            blueprint: domainBlueprint,
            blueprintRef: ref,
            phases: [{ id: "phase-1", title: "build", order: 0 }],
            workItems: [task("t1", { target: { componentId: "c1" } })],
            resourceFacts: [],
          },
        },
        { marker: Symbol("construction-extension-gate") },
      ),
    (error: unknown) =>
      (error as { code?: string }).code === "unsupported_operation",
  );

  // A generic planner is also rejected for a domain-scoped blueprint.
  assert.throws(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-domain",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request,
        },
        { ...matching, id: "generic", domain: "generic" },
        { extensionRegistry },
      ),
    (error: unknown) =>
      (error as { code?: string }).code === "unsupported_operation",
  );
});

test("planner domain is resolved from the referenced blueprint revision", () => {
  const generic = blueprint();
  const specialized = reviseBlueprint(
    generic,
    {
      id: "rev-2",
      revision: "v2",
      intent: { statement: "domain build" },
      components: [{ id: "c1", kind: "wall", label: "wall" }],
      relations: [],
      constraints: [],
      validation: [],
      representation: { kind: "topological", nodes: ["c1"] },
      domainExtension: {
        domainId: "building",
        schemaRevision: "building-r1",
      },
      provenance: {
        recordedAt: 2,
        requirementIds: [],
        spatialRefs: [],
        knowledgeRefs: [],
        evidence: [],
      },
      createdAt: 2,
    } satisfies BlueprintRevisionInput,
    { expectedCurrentRevisionId: "rev-1" },
  );
  const genericPlanner: ConstructionDomainPlanner = {
    id: "generic",
    domain: "generic",
    propose: () => ({
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      workItems: [task("t1", { target: { componentId: "c1" } })],
    }),
  };
  const oldRef = {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: "blueprint-1",
    revision: "rev-1",
  };
  const plan = planConstructionWithDomainPlanner(
    {
      id: "plan-old-revision",
      projectId: "project-1",
      revisionId: "rev-1",
      revision: "v1",
      createdAt: 2,
      request: {
        blueprint: specialized,
        blueprintRef: oldRef,
        currentStateRefs: [],
        resourceFacts: [],
        constraints: [],
        knowledgeRefs: [],
        evidence: [],
      },
    },
    genericPlanner,
  );
  assert.equal(currentConstructionPlanRevision(plan).tasks.length, 1);
  assert.throws(
    () =>
      planConstructionWithDomainPlanner(
        {
          id: "plan-old-revision",
          projectId: "project-1",
          revisionId: "rev-1",
          revision: "v1",
          createdAt: 2,
          request: {
            blueprint: specialized,
            blueprintRef: oldRef,
            currentStateRefs: [],
            resourceFacts: [],
            constraints: [],
            knowledgeRefs: [],
            evidence: [],
          },
        },
        {
          id: "building",
          domain: "building",
          propose: () => ({ phases: [], workItems: [] }),
        },
      ),
    (error: unknown) =>
      (error as { code?: string }).code === "unsupported_operation",
  );
});

test("agriculture fixture uses the same core without hardcoded rules", () => {
  const agricultural = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "prepare and plant a field" },
      components: [
        { id: "plot", kind: "plot", label: "field plot" },
        { id: "irrigation", kind: "irrigation", label: "irrigation" },
        { id: "crop", kind: "crop-area", label: "crop area" },
      ],
      relations: [],
      constraints: [],
      validation: [],
      representation: {
        kind: "topological",
        nodes: ["plot", "irrigation", "crop"],
      },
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
  const plan = planConstructionFromProposal({
    id: "plan-agri",
    projectId: "project-1",
    revisionId: "rev-1",
    revision: "v1",
    createdAt: 2,
    proposal: {
      blueprint: agricultural,
      blueprintRef: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: "blueprint-1",
        revision: "rev-1",
      },
      phases: [{ id: "phase-1", title: "establish", order: 0 }],
      workItems: [
        task("plant", {
          target: { componentId: "crop" },
          prerequisites: [dependency("irrigate", "plant")],
          expectedEffects: [{ id: "e-plant", description: "crop is planted" }],
        }),
        task("prepare", { target: { componentId: "plot" } }),
        task("irrigate", {
          target: { componentId: "irrigation" },
          prerequisites: [dependency("prepare", "irrigate")],
        }),
      ],
      resourceFacts: [
        {
          resource: WATER,
          status: "unknown",
          evidence: [evidence("well-not-observed")],
        },
      ],
      constraints: [],
      validation: [],
      assumptions: [],
      unknowns: [
        {
          id: "u-water",
          kind: "resource",
          description: "well output is unknown",
          requiredObservations: ["measure well output"],
          affectedTaskIds: ["irrigate"],
        },
      ],
      unsupported: [],
      evidence: [evidence("field-survey")],
    },
  });
  const revision = currentConstructionPlanRevision(plan);
  assert.deepEqual(revision.candidateOrder, ["prepare", "irrigate", "plant"]);
  assert.equal(revision.unknowns[0]?.kind, "resource");
  // The domain supplies the order; the core has no agriculture walkthrough.
  assert.equal(Object.hasOwn(revision, "plantAction"), false);
  assert.equal(Object.hasOwn(revision, "harvestAction"), false);
});

test("proposal omits optional planner fields without inventing values", () => {
  const parsed = parseConstructionPlanProposal({
    blueprint: blueprint(),
    blueprintRef: BLUEPRINT_REF,
    phases: [{ id: "phase-1", title: "build", order: 0 }],
    workItems: [{ id: "t1", phaseId: "phase-1", objective: "do t1" }],
    resourceFacts: [],
  });
  assert.deepEqual(parsed.assumptions, []);
  assert.deepEqual(parsed.unknowns, []);
  const plan = planConstructionFromProposal({
    id: "plan-min",
    projectId: "project-1",
    revisionId: "rev-1",
    revision: "v1",
    createdAt: 2,
    proposal: {
      blueprint: blueprint(),
      blueprintRef: BLUEPRINT_REF,
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      workItems: [{ id: "t1", phaseId: "phase-1", objective: "do t1" }],
      resourceFacts: [],
    },
  });
  const revision = currentConstructionPlanRevision(plan);
  assert.deepEqual(revision.tasks[0]?.prerequisites, []);
  assert.deepEqual(revision.tasks[0]?.inputs, []);
  assert.deepEqual(revision.tasks[0]?.expectedEffects, []);
  assert.deepEqual(revision.assumptions, []);
  assert.deepEqual(revision.unknowns, []);
  assert.deepEqual(revision.unsupported, []);
  assert.deepEqual(revision.constraints, []);
  assert.deepEqual(revision.validation, []);
  assert.deepEqual(revision.evidence, []);
  assert.ok(revision.candidateOrder.length === 1);
});

test("proposal validation rejects unknown fields, targets and task refs", () => {
  expectInvalid(
    () =>
      compose([task("t1")], {
        unexpected: true,
      }),
    "planFromProposal.proposal.unexpected",
    "unknown proposal field",
  );
  expectInvalid(
    () =>
      compose([
        task("t1", { target: { componentId: "missing" } }),
      ]),
    "planFromProposal.proposal.tasks[0].target.componentId",
    "target outside the blueprint",
  );
  expectInvalid(
    () =>
      compose([task("t1")], {
        unknowns: [
          {
            id: "u1",
            kind: "resource",
            description: "unknown",
            requiredObservations: [],
            affectedTaskIds: ["missing"],
          },
        ],
      }),
    "planFromProposal.proposal.unknowns[0].affectedTaskIds",
    "unknown referencing a missing task",
  );
  expectInvalid(
    () =>
      compose([
        task("t1", {
          expectedEffects: [
            { id: "e1", description: "first" },
            { id: "e1", description: "second" },
          ],
        }),
      ]),
    "planFromProposal.proposal.tasks[0].expectedEffects",
    "duplicate expected effect id",
  );
  expectInvalid(
    () =>
      compose([
        task("t1", {
          expectedEffects: [
            { id: "e1", description: "x", targetComponentId: "missing" },
          ],
        }),
      ]),
    "planFromProposal.proposal.tasks[0].expectedEffects[0].targetComponentId",
    "expected effect targeting a missing component",
  );
  expectInvalid(
    () =>
      compose([
        task("t1", {
          expectedEffects: [
            { id: "e1", description: "x", validationId: "missing" },
          ],
        }),
      ]),
    "planFromProposal.proposal.tasks[0].expectedEffects[0].validationId",
    "expected effect referencing a missing validation",
  );
  expectInvalid(
    () =>
      compose([], {
        assumptions: [
          {
            id: "a1",
            statement: "supported without evidence",
            status: "supported",
            evidence: [],
          },
        ],
      }),
    "planFromProposal.proposal.assumptions[0].evidence",
    "supported assumption without evidence",
  );
});

test("candidateRank only breaks ties and never changes budget retention", () => {
  const ranked = compose([
    task("a", { candidateRank: 2 }),
    task("b", { candidateRank: 1 }),
    task("c"),
  ]);
  assert.deepEqual(
    currentConstructionPlanRevision(ranked).candidateOrder,
    ["c", "b", "a"],
  );
  // Rank may reorder candidates, but the budget still keeps declaration order.
  const truncated = compose(
    [
      task("a", { candidateRank: 5 }),
      task("b", { candidateRank: 5 }),
      task("c", { candidateRank: 0 }),
    ],
    { maxTasks: 2 },
  );
  const revision = currentConstructionPlanRevision(truncated);
  assert.deepEqual(
    revision.tasks.map((entry) => entry.id),
    ["a", "b"],
  );
  assert.deepEqual(revision.candidateOrder, ["a", "b"]);
  assert.deepEqual(revision.truncation?.droppedTaskIds, ["c"]);
});

test("partial replan retains unaffected tasks and appends a revision", () => {
  const plan = compose([
    task("t1"),
    task("t2"),
    task("t3", { prerequisites: [dependency("t1", "t3")] }),
  ]);
  const previous = currentConstructionPlanRevision(plan);
  const replanned = replanConstructionPlan(
    plan,
    {
      revisionId: "rev-2",
      revision: "v2",
      createdAt: 3,
      blueprint: blueprint(),
      blueprintRef: BLUEPRINT_REF,
      affectedTaskIds: ["t2"],
      workItems: [task("t2", { objective: "do t2 differently" })],
      resourceFacts: [],
      constraints: [],
      validation: [],
      assumptions: [],
      unknowns: [],
      unsupported: [],
      evidence: [evidence("replan")],
      maxTasks: 20,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  const current = currentConstructionPlanRevision(replanned);
  assert.equal(replanned.revisions.length, 2);
  assert.equal(previous.tasks[1]?.objective, "do t2");
  assert.equal(
    current.tasks.find((entry) => entry.id === "t2")?.objective,
    "do t2 differently",
  );
  assert.deepEqual(current.replan?.affectedTaskIds, ["t2"]);
  assert.deepEqual(current.replan?.dependentTaskIds, []);
  assert.equal(current.replan?.previousRevisionId, "rev-1");
  assert.deepEqual(current.candidateOrder, ["t1", "t3", "t2"]);
});

test("partial replan may remove an affected task with no dependents", () => {
  const plan = compose([task("t1"), task("t2")]);
  const replanned = replanConstructionPlan(
    plan,
    {
      revisionId: "rev-2",
      revision: "v2",
      createdAt: 3,
      blueprint: blueprint(),
      blueprintRef: BLUEPRINT_REF,
      affectedTaskIds: ["t2"],
      workItems: [],
      resourceFacts: [],
      constraints: [],
      validation: [],
      assumptions: [],
      unknowns: [],
      unsupported: [],
      evidence: [],
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  const current = currentConstructionPlanRevision(replanned);
  assert.deepEqual(
    current.tasks.map((entry) => entry.id),
    ["t1"],
  );
  // The removed id remains recorded as affected for provenance.
  assert.deepEqual(current.replan?.affectedTaskIds, ["t2"]);
  assert.deepEqual(current.replan?.dependentTaskIds, []);
  assert.equal(replanned.revisions.length, 2);
});

test("partial replan rejects dropped prerequisites and unmarked replacements", () => {
  const plan = compose([
    task("t1"),
    task("t2", { prerequisites: [dependency("t1", "t2")] }),
  ]);
  const base = {
    revisionId: "rev-2",
    revision: "v2",
    createdAt: 3,
    blueprint: blueprint(),
    blueprintRef: BLUEPRINT_REF,
    resourceFacts: [],
    constraints: [],
    validation: [],
    assumptions: [],
    unknowns: [],
    unsupported: [],
    evidence: [],
    maxTasks: 20,
  };
  // Omitting plan-level content is rejected instead of silently erasing it.
  const { assumptions: _omitted, ...incomplete } = base;
  expectInvalid(
    () =>
      replanConstructionPlan(
        plan,
        {
          ...incomplete,
          affectedTaskIds: ["t2"],
          workItems: [task("t2")],
        },
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "replanInput.assumptions",
    "missing plan-level assumptions",
  );
  // Dropping t1 leaves retained t2 with a dangling prerequisite.
  expectInvalid(
    () =>
      replanConstructionPlan(
        plan,
        { ...base, affectedTaskIds: ["t1"], workItems: [] },
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "replanInput.tasks",
    "dropped task still referenced",
  );
  // Replacing a task without declaring it affected is ambiguous.
  expectInvalid(
    () =>
      replanConstructionPlan(
        plan,
        {
          ...base,
          affectedTaskIds: [],
          workItems: [task("t1", { objective: "changed" })],
        },
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "replanInput.workItems",
    "unmarked replacement",
  );
  // The expected current revision is still a hard optimistic guard.
  expectInvalid(
    () =>
      replanConstructionPlan(
        plan,
        { ...base, affectedTaskIds: ["t1"], workItems: [task("t1")] },
        { expectedCurrentRevisionId: "stale" },
      ),
    "options.expectedCurrentRevisionId",
    "stale replan base",
  );
});

test("replan rejects a different blueprint and unknown affected tasks", () => {
  const plan = compose([task("t1")]);
  const otherBlueprint = createBlueprint({
    id: "blueprint-2",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "other" },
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
  const base = {
    revisionId: "rev-2",
    revision: "v2",
    createdAt: 3,
    affectedTaskIds: ["t1"],
    workItems: [task("t1")],
    resourceFacts: [],
    constraints: [],
    validation: [],
    assumptions: [],
    unknowns: [],
    unsupported: [],
    evidence: [],
  };
  expectInvalid(
    () =>
      replanConstructionPlan(
        plan,
        {
          ...base,
          blueprint: otherBlueprint,
          blueprintRef: {
            providerId: "cognitive",
            resourceType: "blueprint",
            resourceId: "blueprint-2",
            revision: "rev-1",
          },
        },
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "replanInput.blueprintRef",
    "different blueprint",
  );
  expectInvalid(
    () =>
      replanConstructionPlan(
        plan,
        {
          ...base,
          blueprint: blueprint(),
          blueprintRef: BLUEPRINT_REF,
          affectedTaskIds: ["missing"],
        },
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "replanInput.affectedTaskIds",
    "unknown affected task",
  );
});

test("blueprint impact rejects mismatched or unchanged inputs", () => {
  const plan = compose([task("foundation", { target: { componentId: "c1" } })]);
  const revision = currentConstructionPlanRevision(plan);
  const v1 = blueprint();
  const other = createBlueprint({
    id: "blueprint-2",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "other" },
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
  expectInvalid(
    () => analyzeConstructionImpact(revision, other, v1),
    "blueprint",
    "wrong previous blueprint",
  );
  expectInvalid(
    () => analyzeConstructionImpact(revision, v1, other),
    "nextBlueprint.id",
    "different next blueprint",
  );
  expectInvalid(
    () => analyzeConstructionImpact(revision, v1, v1),
    "nextBlueprint.currentRevisionId",
    "unchanged blueprint",
  );
  const missingRevision = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-9",
      revision: "v9",
      intent: { statement: "unrelated revision" },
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
  expectInvalid(
    () => analyzeConstructionImpact(revision, missingRevision, v1),
    "blueprint.revision",
    "previous revision is missing",
  );
});

test("stored revisions reject inconsistent order and replan metadata", () => {
  const plan = compose([
    task("t1"),
    task("t2", { prerequisites: [dependency("t1", "t2")] }),
  ]);
  const revision = currentConstructionPlanRevision(plan);
  expectInvalid(
    () =>
      parseConstructionPlanRevision({
        ...revision,
        candidateOrder: ["t2", "t1"],
      }),
    "revision.candidateOrder",
    "dependency-violating candidate order",
  );
  expectInvalid(
    () =>
      parseConstructionPlanRevision({
        ...revision,
        candidateOrder: ["t1", "t1"],
      }),
    "revision.candidateOrder",
    "candidate order missing a task",
  );
  expectInvalid(
    () =>
      parseConstructionPlanRevision({
        ...revision,
        candidateOrder: ["t1"],
      }),
    "revision.candidateOrder",
    "candidate order shorter than the task list",
  );
  const replanned = replanConstructionPlan(
    plan,
    {
      revisionId: "rev-2",
      revision: "v2",
      createdAt: 3,
      blueprint: blueprint(),
      blueprintRef: BLUEPRINT_REF,
      affectedTaskIds: ["t2"],
      workItems: [
        task("t2", { prerequisites: [dependency("t1", "t2")] }),
      ],
      resourceFacts: [],
      constraints: [],
      validation: [],
      assumptions: [],
      unknowns: [],
      unsupported: [],
      evidence: [],
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  const current = currentConstructionPlanRevision(replanned);
  expectInvalid(
    () =>
      parseConstructionPlanRevision({
        ...current,
        replan: { ...current.replan!, previousRevisionId: "other" },
      }),
    "revision.replan.previousRevisionId",
    "replan not matching supersedes",
  );
  expectInvalid(
    () =>
      parseConstructionPlanRevision({
        ...current,
        replan: {
          ...current.replan!,
          dependentTaskIds: ["missing"],
        },
      }),
    "revision.replan",
    "replan referencing a missing dependent task",
  );
  const effectPlan = compose([
    task("t1", {
      validation: [
        {
          id: "v1",
          statement: "bench fits",
          kind: "predicate",
          status: "pending",
          evidence: [],
        },
      ],
      expectedEffects: [
        { id: "e1", description: "bench placed", validationId: "v1" },
      ],
    }),
  ]);
  const effectRevision = currentConstructionPlanRevision(effectPlan);
  expectInvalid(
    () =>
      parseConstructionPlanRevision({
        ...effectRevision,
        tasks: [
          {
            ...effectRevision.tasks[0]!,
            expectedEffects: [
              { id: "e1", description: "bench placed", validationId: "missing" },
            ],
          },
        ],
      }),
    "revision.tasks[0].expectedEffects[0].validationId",
    "stored effect referencing a missing validation",
  );
  // A stored revision cannot claim complete diagnostics while unknowns remain.
  const unknownPlan = compose([], {
    unknowns: [
      {
        id: "u1",
        kind: "spatial",
        description: "terrain is unobserved",
        requiredObservations: ["survey"],
        affectedTaskIds: [],
      },
    ],
  });
  const unknownRevision = currentConstructionPlanRevision(unknownPlan);
  assert.equal(unknownRevision.diagnostics.completeness, "partial");
  expectInvalid(
    () =>
      parseConstructionPlanRevision({
        ...unknownRevision,
        diagnostics: {
          ...unknownRevision.diagnostics,
          completeness: "complete",
        },
      }),
    "revision.diagnostics.completeness",
    "complete diagnostics with unknown information",
  );
  // A root revision in a stored plan cannot claim to be a replan.
  expectInvalid(
    () =>
      parseConstructionPlan({
        id: "plan-1",
        projectId: "project-1",
        revisions: [
          {
            ...revision,
            replan: {
              previousRevisionId: "missing",
              affectedTaskIds: [],
              dependentTaskIds: [],
            },
          },
        ],
        currentRevisionId: revision.id,
      }),
    "constructionPlan.revisions[0].replan",
    "replan metadata on a root revision",
  );
});

test("blueprint impact marks targets and dependents without replanning", () => {
  const plan = compose([
    task("foundation", { target: { componentId: "c1" } }),
    task("wall", {
      target: { componentId: "c2" },
      prerequisites: [dependency("foundation", "wall")],
    }),
    task("finish", {
      prerequisites: [dependency("wall", "finish")],
    }),
    task("effect-only", {
      expectedEffects: [
        { id: "e1", description: "wall is insulated", targetComponentId: "c2" },
      ],
    }),
  ]);
  const revision = currentConstructionPlanRevision(plan);
  const v1 = blueprint();
  const v2 = reviseBlueprint(
    v1,
    {
      id: "rev-2",
      revision: "v2",
      intent: { statement: "build a workshop" },
      components: [
        { id: "c1", kind: "foundation", label: "foundation" },
        { id: "c2", kind: "wall", label: "insulated wall" },
        { id: "c4", kind: "door", label: "door" },
      ],
      relations: [],
      constraints: [],
      validation: [],
      representation: {
        kind: "topological",
        nodes: ["c1", "c2", "c4"],
      },
      provenance: {
        recordedAt: 2,
        requirementIds: [],
        spatialRefs: [],
        knowledgeRefs: [],
        evidence: [evidence("design-review")],
      },
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  const impact = analyzeConstructionImpact(revision, v1, v2);
  assert.deepEqual(impact.changedComponentIds, ["c2"]);
  assert.deepEqual(impact.removedComponentIds, ["c3"]);
  assert.deepEqual(impact.addedComponentIds, ["c4"]);
  assert.deepEqual(impact.affectedTaskIds, ["wall", "effect-only"]);
  assert.deepEqual(impact.dependentTaskIds, ["finish"]);
  assert.equal(impact.nextBlueprintRef.revision, "rev-2");
  assert.ok(impact.reasons.some((reason) => reason.includes("depends")));
  // The plan revision still binds v1; analysis never switches it.
  assert.equal(
    currentConstructionPlanRevision(plan).blueprintRef.revision,
    "rev-1",
  );
});

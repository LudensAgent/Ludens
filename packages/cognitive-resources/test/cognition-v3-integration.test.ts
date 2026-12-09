import assert from "node:assert/strict";
import { test } from "node:test";

import {
  analyzeConstructionImpact,
  analyzeResourceEconomy,
  analyzeStockGap,
  assessMaintenanceState,
  assessOperationalState,
  compareEconomicCandidates,
  createBlueprint,
  createConstructionPlan,
  createImprovementCandidate,
  createInMemoryCognitiveAssetStore,
  createProject,
  createStockPolicy,
  currentConstructionPlanRevision,
  diagnoseFault,
  replanConstructionPlan,
  reviseBlueprint,
  type Blueprint,
  type ConstructionTaskInput,
  type ResourceAmount,
} from "@ludensagent/cognitive-resources/cognition";
import { planConstructionFromProposal } from "@ludensagent/cognitive-resources/cognition/construction/domain";
import { evidence } from "./cognition-test-helpers.ts";
import { design, project } from "./cognition-asset-helpers.ts";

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
const SITE = {
  providerId: "spatial",
  resourceType: "site",
  resourceId: "lake-shore",
  revision: "r1",
};
const KNOWLEDGE = {
  providerId: "knowledge",
  resourceType: "mechanic",
  resourceId: "workshop-construction",
  revision: "k1",
};

function amount(
  source: Extract<ResourceAmount, { status: "known" }>["source"],
  value: number,
  unit = "unit",
): ResourceAmount {
  return {
    status: "known",
    value,
    unit,
    source,
    evidence: [evidence(source)],
  };
}

function blueprint(
  components = [
    { id: "c1", kind: "floor", label: "floor" },
    { id: "c2", kind: "wall", label: "wall" },
  ],
): Blueprint {
  return createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "build a lakeside workshop" },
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
        spatialRefs: [SITE],
        knowledgeRefs: [KNOWLEDGE],
        evidence: [evidence("survey")],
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
const BLUEPRINT_REF_V2 = {
  ...BLUEPRINT_REF,
  revision: "rev-2",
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
    evidence: [evidence("proposal")],
    ...overrides,
  };
}

function compose(workItems: readonly ConstructionTaskInput[], overrides = {}) {
  return planConstructionFromProposal({
    id: "plan-1",
    projectId: "project-1",
    revisionId: "rev-1",
    revision: "v1",
    createdAt: 2,
    proposal: proposal(workItems, overrides),
  });
}

test("scenario A: resource economy feeds a candidate construction plan", () => {
  const snapshots = [
    {
      id: "snap-stone",
      resource: STONE,
      observed: amount("observed", 8, "stone"),
      accessible: amount("accessible", 8, "stone"),
      reserved: amount("reserved", 0, "stone"),
      committed: amount("committed", 1, "stone"),
      evidence: [evidence("inventory")],
      asOf: 1,
    },
    {
      id: "snap-wood",
      resource: WOOD,
      unknownReason: "storage not observed",
      evidence: [evidence("storage-unknown")],
      asOf: 1,
    },
  ];
  const economy = analyzeResourceEconomy({ snapshots });
  assert.equal(economy.availability[0]?.status, "known");
  assert.equal(economy.availability[1]?.status, "unknown");

  const comparison = compareEconomicCandidates([
    {
      id: "candidate-stone",
      label: "stone workshop",
      resources: [{ resource: STONE, amount: amount("estimated", 3, "stone") }],
      risks: ["weather"],
      benefits: ["durable"],
      assumptions: ["site is stable"],
      unknowns: [],
      evidence: [evidence("estimate")],
    },
    {
      id: "candidate-wood",
      label: "wood workshop",
      resources: [{ resource: WOOD, amount: amount("estimated", 2, "wood") }],
      risks: [],
      benefits: ["lighter"],
      assumptions: [],
      unknowns: ["wood availability"],
      evidence: [evidence("estimate")],
    },
  ]);
  assert.equal(comparison.candidates.length, 2);
  assert.equal(comparison.opportunityCosts.length, 2);

  const policy = createStockPolicy({
    id: "policy-1",
    revision: {
      id: "policy-r1",
      revision: "v1",
      status: "active",
      targets: [
        {
          id: "target-stone",
          resource: STONE,
          reserve: amount("reserved", 5, "stone"),
        },
      ],
      evidence: [evidence("policy")],
      createdAt: 1,
    },
  });
  const gap = analyzeStockGap(policy, snapshots);
  assert.equal(gap.gaps[0]?.status, "satisfied");

  const plan = compose(
    [
      task("foundation", {
        target: { componentId: "c1" },
        inputs: [
          {
            id: "i1",
            resource: STONE,
            kind: "material",
            criticality: "required",
            quantity: { value: 3, unit: "stone" },
          },
        ],
        capabilityRequirements: [
          { id: "cap-1", capability: "masonry", criticality: "required" },
        ],
      }),
    ],
    {
      resourceFacts: [
        {
          resource: STONE,
          status: "known",
          available: { value: 8, unit: "stone" },
          committed: { value: 1, unit: "stone" },
          evidence: [evidence("inventory")],
        },
      ],
    },
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.resourceEstimate.complete, true);
  assert.equal(revision.tasks[0]?.status, "planned");
  assert.equal(
    revision.capabilityRequirements[0]?.capability,
    "masonry",
  );
  // L5.5 expresses the capability only; no skill id or execution surface.
  assert.equal(Object.hasOwn(revision.capabilityRequirements[0]!, "skillId"), false);
  assert.equal(Object.hasOwn(plan, "execute"), false);

  // The accepted plan is recorded with the project as composition evidence.
  const store = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => 5,
  });
  store.put({ type: "project", value: project() });
  const planRef = store.put({ type: "construction-plan", value: plan });
  assert.equal(
    store.get(planRef, "exact", { type: "global" })?.asset.type,
    "construction-plan",
  );
});

test("scenario B: design constraints and a 2D blueprint yield a candidate plan", () => {
  const study = design();
  assert.equal(study.alternatives.length, 1);
  const planar = createBlueprint({
    id: "blueprint-2",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "2D layout" },
      components: [
        { id: "c1", kind: "bench", label: "bench" },
        { id: "c2", kind: "aisle", label: "aisle" },
      ],
      relations: [],
      constraints: [],
      validation: [],
      representation: {
        kind: "planar-2d",
        frameRef: SITE,
      },
      detailLevel: "conceptual",
      provenance: {
        recordedAt: 1,
        requirementIds: ["req-1"],
        spatialRefs: [SITE],
        knowledgeRefs: [],
        evidence: [evidence("layout")],
      },
      createdAt: 1,
    },
  });
  const plan = planConstructionFromProposal({
    id: "plan-2",
    projectId: "project-1",
    revisionId: "rev-1",
    revision: "v1",
    createdAt: 2,
    proposal: {
      blueprint: planar,
      blueprintRef: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: planar.id,
        revision: "rev-1",
      },
      phases: [{ id: "phase-1", title: "layout", order: 0 }],
      workItems: [
        task("place-bench", {
          target: { componentId: "c1" },
          validation: [
            {
              id: "v1",
              statement: "bench is inside the aisle",
              kind: "predicate",
              status: "pending",
              evidence: [],
            },
          ],
        }),
      ],
      resourceFacts: [],
      constraints: [],
      validation: [],
      assumptions: [
        {
          id: "a1",
          statement: "the 2D frame matches the site",
          status: "unverified",
          evidence: [],
        },
      ],
      unknowns: [],
      unsupported: [],
      evidence: [evidence("design-review")],
    },
  });
  const revision = currentConstructionPlanRevision(plan);
  assert.equal(revision.blueprintRef.resourceId, "blueprint-2");
  assert.equal(revision.tasks[0]?.validation[0]?.statement,
    "bench is inside the aisle");
  assert.equal(revision.assumptions[0]?.statement,
    "the 2D frame matches the site");
});

test("scenario C: lakeside workshop composes refs without acquiring capabilities", () => {
  const plan = compose(
    [
      task("prepare-site", {
        target: { componentId: "c1" },
        evidence: [evidence("site-evidence")],
        capabilityRequirements: [
          { id: "cap-1", capability: "site-preparation", criticality: "required" },
        ],
      }),
      task("raise-wall", {
        target: { componentId: "c2" },
        prerequisites: [
          {
            id: "dep-1",
            from: { kind: "task", id: "prepare-site" },
            to: { kind: "task", id: "raise-wall" },
            kind: "precedes",
          },
        ],
        capabilityRequirements: [
          { id: "cap-2", capability: "masonry", criticality: "required" },
        ],
      }),
    ],
    {
      assumptions: [
        {
          id: "a1",
          statement: "lake water level is stable",
          status: "unverified",
          evidence: [evidence("water-level")],
        },
      ],
      unknowns: [
        {
          id: "u1",
          kind: "spatial",
          description: "shoreline may shift after rain",
          requiredObservations: ["re-survey after rain"],
          affectedTaskIds: ["prepare-site"],
          evidence: [evidence("weather")],
        },
      ],
    },
  );
  const revision = currentConstructionPlanRevision(plan);
  assert.deepEqual(revision.candidateOrder, ["prepare-site", "raise-wall"]);
  assert.equal(revision.unknowns[0]?.kind, "spatial");
  assert.equal(revision.assumptions[0]?.status, "unverified");
  // The blueprint provenance keeps spatial/knowledge refs; the plan references
  // the blueprint instead of copying site or knowledge data.
  const blueprintRevision = blueprint().revisions[0]!;
  assert.deepEqual(blueprintRevision.provenance.spatialRefs, [SITE]);
  assert.deepEqual(blueprintRevision.provenance.knowledgeRefs, [KNOWLEDGE]);
  assert.equal(Object.hasOwn(revision, "skills"), false);
  assert.equal(Object.hasOwn(revision, "actions"), false);
});

test("scenario D: blueprint v1 to v2 never switches a plan automatically", () => {
  const plan = compose([
    task("floor", { target: { componentId: "c1" } }),
    task("wall", {
      target: { componentId: "c2" },
      prerequisites: [
        {
          id: "dep-1",
          from: { kind: "task", id: "floor" },
          to: { kind: "task", id: "wall" },
          kind: "precedes",
        },
      ],
    }),
  ]);
  const v1 = blueprint();
  const v2 = reviseBlueprint(
    v1,
    {
      id: "rev-2",
      revision: "v2",
      intent: { statement: "build a lakeside workshop" },
      components: [
        { id: "c1", kind: "floor", label: "floor" },
        { id: "c2", kind: "wall", label: "insulated wall" },
        { id: "c3", kind: "door", label: "door" },
      ],
      relations: [],
      constraints: [],
      validation: [],
      representation: {
        kind: "topological",
        nodes: ["c1", "c2", "c3"],
      },
      provenance: {
        recordedAt: 2,
        requirementIds: [],
        spatialRefs: [SITE],
        knowledgeRefs: [KNOWLEDGE],
        evidence: [evidence("revision")],
      },
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  const impact = analyzeConstructionImpact(
    currentConstructionPlanRevision(plan),
    v1,
    v2,
  );
  assert.deepEqual(impact.changedComponentIds, ["c2"]);
  assert.deepEqual(impact.affectedTaskIds, ["wall"]);
  // The existing plan still binds rev-1.
  assert.equal(
    currentConstructionPlanRevision(plan).blueprintRef.revision,
    "rev-1",
  );
  // Only an explicit L7-authorized replan creates p2 bound to rev-2.
  const p2 = replanConstructionPlan(
    plan,
    {
      revisionId: "rev-2",
      revision: "v2",
      createdAt: 3,
      blueprint: v2,
      blueprintRef: BLUEPRINT_REF_V2,
      affectedTaskIds: ["wall"],
      workItems: [
        task("wall", {
          target: { componentId: "c2" },
          prerequisites: [
            {
              id: "dep-1",
              from: { kind: "task", id: "floor" },
              to: { kind: "task", id: "wall" },
              kind: "precedes",
            },
          ],
          objective: "raise an insulated wall",
        }),
      ],
      resourceFacts: [],
      constraints: [],
      validation: [],
      assumptions: [],
      unknowns: [],
      unsupported: [],
      evidence: [evidence("design-change")],
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(p2.revisions.length, 2);
  assert.equal(
    currentConstructionPlanRevision(p2).blueprintRef.revision,
    "rev-2",
  );
  assert.deepEqual(
    currentConstructionPlanRevision(p2).replan?.affectedTaskIds,
    ["wall"],
  );
  assert.equal(
    currentConstructionPlanRevision(plan).blueprintRef.revision,
    "rev-1",
  );
});

test("scenario E: facility anomaly creates candidates and new revisions only explicitly", () => {
  const operational = assessOperationalState("facility-1", [
    {
      id: "obs-1",
      status: "blocked",
      observedAt: 1,
      evidence: [evidence("blocked-channel")],
      cause: "irrigation channel blocked",
    },
  ]);
  assert.equal(operational.status, "blocked");
  assert.ok(operational.reasons.includes("irrigation channel blocked"));

  const diagnosis = diagnoseFault({
    facilityId: "facility-1",
    symptom: "crop yield dropped",
    diagnosedAt: 2,
    candidates: [
      {
        id: "water",
        cause: "irrigation channel blocked",
        status: "supported",
        confidence: { kind: "qualitative", level: "medium" },
        supporting: [evidence("blocked-channel")],
        counter: [],
        requiredObservations: ["inspect the channel"],
      },
      {
        id: "soil",
        cause: "soil nutrient loss",
        status: "hypothesis",
        confidence: { kind: "unknown" },
        supporting: [evidence("leaf-pale")],
        counter: [evidence("healthy-sample")],
        requiredObservations: ["sample more plots"],
      },
    ],
  });
  assert.equal(diagnosis.status, "diagnosed");
  assert.equal(diagnosis.candidates.length, 2);

  const improvement = createImprovementCandidate({
    id: "improve-1",
    kind: "reliability",
    description: "add a second irrigation channel",
    references: [BLUEPRINT_REF],
    evidence: [evidence("fault")],
    status: "suggested",
  });
  assert.equal(improvement.status, "suggested");

  // Repair evidence alone is not recovery; a later inspection is required.
  assert.equal(
    assessMaintenanceState("facility-1", [
      {
        id: "repair",
        kind: "repair-evidence",
        observedAt: 3,
        evidence: [evidence("repair")],
      },
    ]).status,
    "inspection-required",
  );
  assert.equal(
    assessOperationalState("facility-1", [
      {
        id: "obs-2",
        status: "operational",
        observedAt: 4,
        evidence: [evidence("inspection")],
      },
    ]).status,
    "operational",
  );

  // Project/blueprint/plan revisions are explicit and append-only.
  const projectValue = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    at: 1,
  });
  assert.equal(projectValue.id, project().id);
  const plan = compose([task("repair-channel", { target: { componentId: "c1" } })]);
  const replanned = replanConstructionPlan(
    plan,
    {
      revisionId: "rev-2",
      revision: "v2",
      createdAt: 4,
      blueprint: blueprint(),
      blueprintRef: BLUEPRINT_REF,
      affectedTaskIds: ["repair-channel"],
      workItems: [
        task("repair-channel", {
          target: { componentId: "c1" },
          objective: "repair and verify the channel",
        }),
      ],
      resourceFacts: [],
      constraints: [],
      validation: [],
      assumptions: [],
      unknowns: [],
      unsupported: [],
      evidence: [evidence("diagnosis")],
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(replanned.revisions.length, 2);
  assert.equal(
    currentConstructionPlanRevision(plan).tasks[0]?.objective,
    "do repair-channel",
  );
});

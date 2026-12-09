import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createBlueprint,
  createPlan,
  currentBlueprintRevision,
  readBlueprintRevision,
  readPlanRevision,
  reviseBlueprint,
  type BlueprintRepresentation,
  type BlueprintRevisionInput,
} from "@ludensagent/cognitive-resources/cognition";
import { parseBlueprint } from "@ludensagent/cognitive-resources/cognition/blueprint/validation";
import {
  evidence,
  expectInvalid,
  expectNotFound,
} from "./cognition-test-helpers.ts";

const FRAME = {
  providerId: "spatial",
  resourceType: "frame",
  resourceId: "frame-1",
  revision: "r1",
};

const PROJECTION = {
  providerId: "spatial",
  resourceType: "spatial-projection",
  resourceId: "projection-1",
  revision: "r1",
};

const BOUNDS_2D = {
  kind: "bounds-2d" as const,
  frameRef: FRAME,
  min: [0, 0] as const,
  max: [4, 4] as const,
};

const BOUNDS_3D = {
  kind: "bounds-3d" as const,
  frameRef: FRAME,
  min: [0, 0, 0] as const,
  max: [4, 4, 4] as const,
};

function revision(
  overrides: Partial<BlueprintRevisionInput> = {},
): BlueprintRevisionInput {
  return {
    id: "rev-1",
    revision: "v1",
    intent: {
      statement: "build a workshop",
      requirementIds: ["req-1"],
    },
    components: [
      {
        id: "c1",
        kind: "wall",
        label: "north wall",
        bounds: BOUNDS_2D,
        attributes: [{ key: "material", value: "stone" }],
        requirementIds: ["req-1"],
        evidence: [evidence("component")],
      },
      {
        id: "c2",
        kind: "wall",
        label: "south wall",
      },
    ],
    relations: [
      {
        id: "r1",
        kind: "faces",
        fromComponentId: "c1",
        toComponentId: "c2",
      },
    ],
    constraints: [
      {
        id: "co1",
        kind: "spatial",
        status: "unknown",
        description: "terrain stability unknown",
        evidence: [],
      },
    ],
    validation: [
      {
        id: "v1",
        statement: "both walls exist",
        kind: "observation",
        status: "pending",
        evidence: [],
      },
    ],
    representation: { kind: "planar-2d", frameRef: FRAME },
    provenance: {
      recordedAt: 1,
      requirementIds: ["req-1"],
      spatialRefs: [PROJECTION],
      knowledgeRefs: [],
      evidence: [evidence("provenance")],
    },
    createdAt: 1,
    ...overrides,
  };
}

test("blueprint creation records target components, relations and provenance", () => {
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision(),
  });
  assert.equal(blueprint.currentRevisionId, "rev-1");
  const current = currentBlueprintRevision(blueprint);
  assert.equal(current.components.length, 2);
  assert.equal(current.relations[0]?.fromComponentId, "c1");
  assert.equal(current.provenance.spatialRefs[0]?.resourceId, "projection-1");
  assert.deepEqual(readBlueprintRevision(blueprint, "rev-1"), current);
  expectNotFound(
    () => readBlueprintRevision(blueprint, "missing"),
    "unknown blueprint revision",
  );
  assert.ok(Object.isFrozen(blueprint));
  assert.ok(Object.isFrozen(current));
});

test("blueprint revisions append immutably", () => {
  const first = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision(),
  });
  const v1 = readBlueprintRevision(first, "rev-1");
  const v1Snapshot = JSON.stringify(v1);

  expectInvalid(
    () =>
      reviseBlueprint(
        first,
        revision({ id: "rev-2", revision: "v2", createdAt: 2 }),
        { expectedCurrentRevisionId: "stale" },
      ),
    "options.expectedCurrentRevisionId",
    "stale expected revision",
  );
  expectInvalid(
    () =>
      reviseBlueprint(
        first,
        revision({ id: "rev-1", revision: "v2", createdAt: 2 }),
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "revision.id",
    "duplicate revision id",
  );
  expectInvalid(
    () =>
      reviseBlueprint(
        first,
        revision({ id: "rev-2", revision: "v1", createdAt: 2 }),
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "revision.revision",
    "duplicate revision label",
  );
  expectInvalid(
    () =>
      reviseBlueprint(
        first,
        revision({ id: "rev-2", revision: "v2", createdAt: 0 }),
        { expectedCurrentRevisionId: "rev-1" },
      ),
    "blueprint.revisions",
    "revision time regression",
  );

  const second = reviseBlueprint(
    first,
    revision({
      id: "rev-2",
      revision: "v2",
      components: [{ id: "c1", kind: "wall", label: "taller wall" }],
      relations: [],
      representation: { kind: "topological", nodes: ["c1"] },
      createdAt: 2,
    }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.equal(second.currentRevisionId, "rev-2");
  assert.equal(readBlueprintRevision(second, "rev-2").supersedes, "rev-1");
  assert.equal(
    JSON.stringify(readBlueprintRevision(second, "rev-1")),
    v1Snapshot,
    "v1 must not change when v2 is appended",
  );
});

test("blueprints support every cross-game representation", () => {
  const representations: readonly BlueprintRepresentation[] = [
    { kind: "planar-2d", frameRef: FRAME },
    {
      kind: "layered",
      frameRef: FRAME,
      levels: [
        { id: "ground", index: 0 },
        { id: "upper", index: 1, height: 3 },
      ],
    },
    { kind: "voxel-3d", frameRef: FRAME },
    { kind: "continuous-3d", frameRef: FRAME, units: "meter" },
    {
      kind: "native-geometry",
      schemaId: "fixture/native",
      schemaRevision: "schema-r1",
      frameRef: FRAME,
    },
    { kind: "topological", nodes: ["room-a", "room-b"] },
  ];
  representations.forEach((representation, index) => {
    const blueprint = createBlueprint({
      id: `blueprint-${index}`,
      projectId: "project-1",
      revision: revision({
        components:
          representation.kind === "topological"
            ? [{ id: "c1", kind: "room", label: "room" }]
            : [],
        relations: [],
        representation,
      }),
    });
    assert.equal(currentBlueprintRevision(blueprint).representation.kind, representation.kind);
  });
});

test("blueprint representation and bounds rules are enforced", () => {
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          components: [
            {
              id: "c1",
              kind: "room",
              label: "room",
              bounds: BOUNDS_2D,
            },
          ],
          relations: [],
          representation: { kind: "topological", nodes: ["c1"] },
        }),
      }),
    "blueprint.revision.components[0].bounds",
    "topological bounds",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          representation: {
            kind: "voxel-3d",
            frameRef: {
              providerId: "spatial",
              resourceType: "frame",
              resourceId: "other-frame",
            },
          },
        }),
      }),
    "blueprint.revision.components[0].bounds.frameRef",
    "bounds frame mismatch",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          representation: {
            kind: "layered",
            levels: [
              { id: "a", index: 0 },
              { id: "b", index: 0 },
            ],
          },
        }),
      }),
    "blueprint.revision.representation.levels[1].index",
    "duplicate level index",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          representation: { kind: "voxel-3d" } as never,
        }),
      }),
    "blueprint.revision.representation.frameRef",
    "voxel without frame",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          representation: {
            kind: "native-geometry",
            schemaId: "fixture/native",
          } as never,
        }),
      }),
    "blueprint.revision.representation.schemaRevision",
    "native without schema revision",
  );
});

test("blueprint relations must reference existing distinct components", () => {
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          relations: [
            {
              id: "r1",
              kind: "faces",
              fromComponentId: "c1",
              toComponentId: "missing",
            },
          ],
        }),
      }),
    "blueprint.revision.relations[0].toComponentId",
    "unknown relation target",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          relations: [
            {
              id: "r1",
              kind: "faces",
              fromComponentId: "c1",
              toComponentId: "c1",
            },
          ],
        }),
      }),
    "blueprint.revision.relations[0].toComponentId",
    "self relation",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          components: [
            { id: "c1", kind: "wall", label: "a" },
            { id: "c1", kind: "wall", label: "b" },
          ],
          relations: [],
        }),
      }),
    "blueprint.revision.components[1].id",
    "duplicate component",
  );
});

test("blueprint relations may reference spatial relations", () => {
  const spatialRelationRef = {
    providerId: "spatial",
    resourceType: "spatial-relation",
    resourceId: "relation-1",
    revision: "r1",
  };
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision({
      relations: [
        {
          id: "r1",
          kind: "faces",
          fromComponentId: "c1",
          toComponentId: "c2",
          spatialRelationRef,
        },
      ],
    }),
  });
  assert.deepEqual(
    currentBlueprintRevision(blueprint).relations[0]?.spatialRelationRef,
    spatialRelationRef,
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          relations: [
            {
              id: "r1",
              kind: "faces",
              fromComponentId: "c1",
              toComponentId: "c2",
              spatialRelationRef: { ...spatialRelationRef, resourceType: "design" },
            },
          ],
        }),
      }),
    "blueprint.revision.relations[0].spatialRelationRef.resourceType",
    "wrong spatial relation type",
  );
});

test("blueprint intent and provenance must agree on the design reference", () => {
  const designRef = {
    providerId: "cognitive",
    resourceType: "design",
    resourceId: "design-1",
    revision: "rev-1",
  };
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          intent: {
            statement: "build",
            designRef,
            designAlternativeId: "a1",
          },
        }),
      }),
    "blueprint.revision.provenance.designRef",
    "design ref mismatch",
  );
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision({
      intent: {
        statement: "build",
        designRef,
        designAlternativeId: "a1",
      },
      provenance: {
        recordedAt: 1,
        designRef,
        designAlternativeId: "a1",
        requirementIds: ["req-1"],
        spatialRefs: [PROJECTION],
        knowledgeRefs: [],
        evidence: [evidence("provenance")],
      },
    }),
  });
  assert.deepEqual(
    currentBlueprintRevision(blueprint).intent.designRef,
    designRef,
  );

  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          intent: { statement: "build", designRef },
          provenance: {
            recordedAt: 1,
            designRef,
            designAlternativeId: "a1",
            requirementIds: ["req-1"],
            spatialRefs: [PROJECTION],
            knowledgeRefs: [],
            evidence: [evidence("provenance")],
          },
        }),
      }),
    "blueprint.revision.intent.designRef",
    "intent missing alternative id",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          intent: { statement: "build", designRef, designAlternativeId: "a1" },
          provenance: {
            recordedAt: 1,
            designRef,
            requirementIds: ["req-1"],
            spatialRefs: [PROJECTION],
            knowledgeRefs: [],
            evidence: [evidence("provenance")],
          },
        }),
      }),
    "blueprint.revision.provenance.designRef",
    "provenance missing alternative id",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          intent: { statement: "build", designRef, designAlternativeId: "a1" },
          provenance: {
            recordedAt: 1,
            designRef,
            designAlternativeId: "a2",
            requirementIds: ["req-1"],
            spatialRefs: [PROJECTION],
            knowledgeRefs: [],
            evidence: [evidence("provenance")],
          },
        }),
      }),
    "blueprint.revision.provenance.designAlternativeId",
    "alternative id mismatch",
  );
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          intent: {
            statement: "build",
            requirementIds: ["req-2"],
            designRef,
            designAlternativeId: "a1",
          },
          provenance: {
            recordedAt: 1,
            designRef,
            designAlternativeId: "a1",
            requirementIds: ["req-1"],
            spatialRefs: [PROJECTION],
            knowledgeRefs: [],
            evidence: [evidence("provenance")],
          },
        }),
      }),
    "blueprint.revision.provenance.requirementIds",
    "intent requirement missing from provenance",
  );
});

test("an old plan keeps its exact blueprint revision after a blueprint update", () => {
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision(),
  });
  const blueprintRef = {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: blueprint.id,
    revision: "rev-1",
  };
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "draft",
      activities: [],
      blueprintRef,
      createdAt: 1,
    },
  });
  reviseBlueprint(
    blueprint,
    revision({ id: "rev-2", revision: "v2", createdAt: 2 }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  assert.deepEqual(
    readPlanRevision(plan, "rev-1").blueprintRef,
    blueprintRef,
    "plan v1 must still reference blueprint v1",
  );
});

test("blueprint asset rejects branching revision chains", () => {
  const first = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision(),
  });
  const v1 = readBlueprintRevision(first, "rev-1");
  const second = reviseBlueprint(
    first,
    revision({ id: "rev-2", revision: "v2", createdAt: 2 }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  const v2 = readBlueprintRevision(second, "rev-2");
  expectInvalid(
    () =>
      parseBlueprint({
        id: "blueprint-1",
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
    "blueprint.revisions",
    "branching blueprint chain",
  );
});

test("voxel blueprints accept 3D target bounds", () => {
  const blueprint = createBlueprint({
    id: "blueprint-voxel",
    projectId: "project-1",
    revision: revision({
      components: [
        {
          id: "c1",
          kind: "wall",
          label: "north wall",
          bounds: BOUNDS_3D,
        },
      ],
      relations: [],
      representation: { kind: "voxel-3d", frameRef: FRAME },
    }),
  });
  assert.equal(
    currentBlueprintRevision(blueprint).components[0]?.bounds?.kind,
    "bounds-3d",
  );
});

test("blueprint components support semantic attributes", () => {
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          components: [
            {
              id: "c1",
              kind: "wall",
              label: "wall",
              attributes: [
                { key: "material", value: "stone" },
                { key: "material", value: "wood" },
              ],
            },
          ],
          relations: [],
        }),
      }),
    "blueprint.revision.components[0].attributes[1].key",
    "duplicate attribute",
  );
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision({
      components: [
        {
          id: "c1",
          kind: "wall",
          label: "wall",
          attributes: [{ key: "material", value: "stone" }],
        },
      ],
      relations: [],
    }),
  });
  assert.equal(
    currentBlueprintRevision(blueprint).components[0]?.attributes?.[0]?.value,
    "stone",
  );
});

test("layered representations reject duplicate level ids", () => {
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          components: [],
          relations: [],
          representation: {
            kind: "layered",
            levels: [
              { id: "floor", index: 0 },
              { id: "floor", index: 1 },
            ],
          },
        }),
      }),
    "blueprint.revision.representation.levels[1].id",
    "duplicate level id",
  );
});

test("component bounds may supply a frame when the representation omits one", () => {
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision({
      components: [
        {
          id: "c1",
          kind: "wall",
          label: "wall",
          bounds: BOUNDS_2D,
        },
      ],
      relations: [],
      representation: { kind: "planar-2d" },
    }),
  });
  assert.equal(
    currentBlueprintRevision(blueprint).representation.kind,
    "planar-2d",
  );
});

test("blueprint optional fields are preserved across representations", () => {
  const full = createBlueprint({
    id: "blueprint-full",
    projectId: "project-1",
    revision: revision({
      intent: { statement: "no explicit requirement ids" },
      components: [
        {
          id: "c1",
          kind: "wall",
          label: "wall",
          role: "structural",
          attributes: [{ key: "material", value: "stone" }],
          evidence: [evidence("component")],
        },
      ],
      relations: [],
      representation: {
        kind: "continuous-3d",
        frameRef: FRAME,
        units: "meter",
        note: "continuous representation",
      },
    }),
  });
  const current = currentBlueprintRevision(full);
  assert.equal(current.intent.requirementIds, undefined);
  assert.equal(current.components[0]?.role, "structural");
  assert.equal(current.representation.kind, "continuous-3d");

  const native = createBlueprint({
    id: "blueprint-native",
    projectId: "project-1",
    revision: revision({
      components: [],
      relations: [],
      representation: {
        kind: "native-geometry",
        schemaId: "fixture/native",
        schemaRevision: "r1",
        note: "no frame yet",
      },
    }),
  });
  assert.equal(currentBlueprintRevision(native).representation.kind, "native-geometry");

  const topological = createBlueprint({
    id: "blueprint-topological",
    projectId: "project-1",
    revision: revision({
      components: [{ id: "c1", kind: "room", label: "room" }],
      relations: [],
      representation: {
        kind: "topological",
        nodes: ["c1"],
        note: "abstract layout",
      },
    }),
  });
  assert.equal(currentBlueprintRevision(topological).representation.kind, "topological");

  const layered = createBlueprint({
    id: "blueprint-layered",
    projectId: "project-1",
    revision: revision({
      components: [],
      relations: [],
      representation: {
        kind: "layered",
        levels: [{ id: "ground", index: 0, label: "ground floor" }],
        note: "two floors",
      },
    }),
  });
  assert.equal(currentBlueprintRevision(layered).representation.kind, "layered");
});

test("blueprints preserve relation descriptions and evidence", () => {
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision({
      relations: [
        {
          id: "r1",
          kind: "faces",
          fromComponentId: "c1",
          toComponentId: "c2",
          description: "walls face each other",
          evidence: [evidence("relation")],
        },
      ],
    }),
  });
  assert.equal(
    currentBlueprintRevision(blueprint).relations[0]?.description,
    "walls face each other",
  );
});

test("blueprint intent and provenance reject different design references", () => {
  const first = {
    providerId: "cognitive",
    resourceType: "design",
    resourceId: "design-1",
    revision: "rev-1",
  };
  const second = {
    providerId: "cognitive",
    resourceType: "design",
    resourceId: "design-2",
    revision: "rev-1",
  };
  expectInvalid(
    () =>
      createBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revision: revision({
          intent: {
            statement: "build",
            designRef: first,
            designAlternativeId: "a1",
          },
          provenance: {
            recordedAt: 1,
            designRef: second,
            designAlternativeId: "a1",
            requirementIds: ["req-1"],
            spatialRefs: [PROJECTION],
            knowledgeRefs: [],
            evidence: [evidence("provenance")],
          },
        }),
      }),
    "blueprint.revision.provenance.designRef",
    "different design references",
  );
});

test("blueprint asset rejects two roots", () => {
  const first = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: revision(),
  });
  const v1 = readBlueprintRevision(first, "rev-1");
  const second = reviseBlueprint(
    first,
    revision({ id: "rev-2", revision: "v2", createdAt: 2 }),
    { expectedCurrentRevisionId: "rev-1" },
  );
  const v2 = readBlueprintRevision(second, "rev-2");
  expectInvalid(
    () =>
      parseBlueprint({
        id: "blueprint-1",
        projectId: "project-1",
        revisions: [
          v1,
          { ...v2, id: "rev-3", revision: "v3", supersedes: undefined },
        ],
        currentRevisionId: "rev-3",
      }),
    "blueprint.revisions",
    "two roots",
  );
});


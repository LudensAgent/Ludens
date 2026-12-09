import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createBlueprint,
  createBlueprintExtensionRegistry,
  currentBlueprintRevision,
  type BlueprintRevisionInput,
  type BlueprintRepresentation,
} from "@ludensagent/cognitive-resources/cognition";
import { evidence, expectInvalid } from "./cognition-test-helpers.ts";

const FRAME = {
  providerId: "spatial",
  resourceType: "frame",
  resourceId: "frame-1",
  revision: "r1",
};

function revision(
  overrides: Partial<BlueprintRevisionInput> = {},
): BlueprintRevisionInput {
  return {
    id: "rev-1",
    revision: "v1",
    intent: { statement: "build a production line" },
    components: [
      {
        id: "line",
        kind: "process-line",
        label: "line",
      },
    ],
    relations: [],
    representation: {
      kind: "extension",
      extensionId: "factory.layout.v1",
      schemaId: "factory.layout",
      schemaRevision: "layout-r1",
      frameRef: FRAME,
      contentRef: {
        providerId: "world",
        resourceType: "layout",
        resourceId: "layout-1",
        revision: "l1",
      },
    },
    domainExtension: {
      domainId: "factory.production",
      schemaRevision: "domain-r1",
    },
    detailLevel: "layout",
    provenance: {
      recordedAt: 1,
      requirementIds: [],
      spatialRefs: [],
      knowledgeRefs: [],
      evidence: [evidence("blueprint")],
    },
    createdAt: 1,
    ...overrides,
  };
}

function blueprint(
  representation: BlueprintRepresentation = revision().representation,
  components: BlueprintRevisionInput["components"] =
    revision().components,
) {
  return createBlueprint({
    id: "blueprint-ext",
    projectId: "project-1",
    revision: revision({ representation, components }),
  });
}

test("extension representations and domain identities round-trip", () => {
  const value = blueprint();
  const current = currentBlueprintRevision(value);
  assert.equal(current.representation.kind, "extension");
  assert.equal(
    current.representation.kind === "extension"
      ? current.representation.schemaId
      : undefined,
    "factory.layout",
  );
  assert.deepEqual(current.domainExtension, {
    domainId: "factory.production",
    schemaRevision: "domain-r1",
  });
  assert.equal(current.detailLevel, "layout");
  assert.ok(Object.isFrozen(current));
  assert.equal(
    JSON.stringify(current.representation).includes("layout-1"),
    true,
  );
});

test("extension representation fields are strictly parsed", () => {
  expectInvalid(
    () =>
      blueprint({
        kind: "extension",
        extensionId: "factory.layout.v1",
        schemaRevision: "layout-r1",
      } as never),
    "blueprint.revision.representation.schemaId",
    "missing schema id",
  );
  expectInvalid(
    () =>
      blueprint({
        kind: "extension",
        extensionId: "factory.layout.v1",
        schemaId: "factory.layout",
        schemaRevision: "layout-r1",
        contentRef: {
          providerId: "world",
          resourceType: "layout",
          resourceId: "layout-1",
        },
      }),
    "blueprint.revision.representation.contentRef",
    "unanchored content ref",
  );
});

test("layered components require a declared level and no level elsewhere", () => {
  const layered: BlueprintRepresentation = {
    kind: "layered",
    frameRef: FRAME,
    levels: [
      { id: "ground", index: 0 },
      { id: "upper", index: 1 },
    ],
  };
  const valid = blueprint(layered, [
    {
      id: "wall",
      kind: "wall",
      label: "upper wall",
      levelRef: "upper",
    },
  ]);
  assert.equal(
    currentBlueprintRevision(valid).components[0]?.levelRef,
    "upper",
  );

  expectInvalid(
    () =>
      blueprint(layered, [
        {
          id: "wall",
          kind: "wall",
          label: "missing level",
          levelRef: "roof",
        },
      ]),
    "blueprint.revision.components[0].levelRef",
    "unknown level",
  );
  expectInvalid(
    () =>
      blueprint(layered, [
        {
          id: "wall",
          kind: "wall",
          label: "no level",
        },
      ]),
    "blueprint.revision.components[0].levelRef",
    "missing level association",
  );
  expectInvalid(
    () =>
      blueprint(
        { kind: "planar-2d", frameRef: FRAME },
        [
          {
            id: "wall",
            kind: "wall",
            label: "planar level",
            levelRef: "ground",
          },
        ],
      ),
    "blueprint.revision.components[0].levelRef",
    "levelRef on planar representation",
  );
});

test("extension registry resolves exact, compatible and unsupported revisions", () => {
  const registry = createBlueprintExtensionRegistry();
  registry.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r2",
    compatibleRevisions: ["layout-r1"],
    capabilities: ["inspect"],
    description: "factory layout",
  });
  assert.deepEqual(
    registry.resolve({
      kind: "representation",
      id: "factory.layout.v1",
      schemaId: "factory.layout",
      schemaRevision: "layout-r2",
    }),
    {
      status: "supported",
      compatibility: "exact",
      descriptor: {
        kind: "representation",
        id: "factory.layout.v1",
        schemaId: "factory.layout",
        schemaRevision: "layout-r2",
        compatibleRevisions: ["layout-r1"],
        capabilities: ["inspect"],
        description: "factory layout",
      },
    },
  );
  assert.equal(
    registry.resolve({
      kind: "representation",
      id: "factory.layout.v1",
      schemaId: "factory.layout",
      schemaRevision: "layout-r1",
    }).compatibility,
    "compatible",
  );
  assert.equal(
    registry.resolve({
      kind: "representation",
      id: "factory.layout.v1",
      schemaId: "factory.layout",
      schemaRevision: "layout-r0",
    }).status,
    "unsupported",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "representation",
        id: "factory.layout.v1",
        schemaId: "factory.layout",
        schemaRevision: "layout-r2",
      }),
    "descriptor",
    "duplicate descriptor",
  );
});

test("extension registry rejects malformed descriptors and validators", () => {
  const registry = createBlueprintExtensionRegistry();
  expectInvalid(
    () =>
      registry.register({
        kind: "unknown" as never,
        id: "x",
        schemaRevision: "r1",
      }),
    "descriptor.kind",
    "unknown extension kind",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "representation",
        id: "",
        schemaId: "factory.layout",
        schemaRevision: "r1",
      }),
    "descriptor.id",
    "empty extension id",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "representation",
        id: "x".repeat(501),
        schemaId: "factory.layout",
        schemaRevision: "r1",
      }),
    "descriptor.id",
    "oversized extension id",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "representation",
        id: "factory.layout.v1",
        schemaId: "factory.layout",
        schemaRevision: "layout-r1",
        compatibleRevisions: Array.from(
          { length: 33 },
          (_, index) => `r${index}`,
        ),
      }),
    "descriptor.compatibleRevisions",
    "too many compatible revisions",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "representation",
        id: "factory.layout.v1",
        schemaRevision: "layout-r1",
      } as never),
    "descriptor.schemaId",
    "representation without schema id",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "domain",
        id: "factory.production",
        schemaId: "factory",
        schemaRevision: "domain-r1",
      } as never),
    "descriptor.schemaId",
    "domain with schema id",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "domain",
        id: "factory.production",
        schemaRevision: "domain-r1",
        extra: true,
      } as never),
    "descriptor.extra",
    "unknown descriptor field",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "domain",
        id: 42,
        schemaRevision: "domain-r1",
      } as never),
    "descriptor.id",
    "non-string extension id",
  );
  expectInvalid(
    () => registry.register(null as never),
    "descriptor",
    "null descriptor",
  );
  expectInvalid(
    () =>
      registry.register({
        kind: "domain",
        id: "factory.production",
        schemaRevision: "domain-r1",
        compatibleRevisions: "r1",
      } as never),
    "descriptor.compatibleRevisions",
    "non-array compatible revisions",
  );
  const requirement = {
    kind: "representation" as const,
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
  };
  expectInvalid(
    () =>
      createBlueprintExtensionRegistry({
        validators: [
          { requirement, validate: () => [] },
          { requirement, validate: () => [] },
        ],
      }),
    "validator.layer",
    "duplicate validator",
  );
  expectInvalid(
    () =>
      createBlueprintExtensionRegistry({
        validators: [
          {
            requirement,
            layer: "unknown" as never,
            validate: () => [],
          },
        ],
      }),
    "validator.layer",
    "unknown validation layer",
  );
});

test("extension dependency cycles are bounded", () => {
  const current = currentBlueprintRevision(blueprint());
  const registry = createBlueprintExtensionRegistry();
  registry.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
    requires: [
      {
        kind: "domain",
        id: "factory.production",
        schemaRevision: "domain-r1",
      },
    ],
  });
  registry.register({
    kind: "domain",
    id: "factory.production",
    schemaRevision: "domain-r1",
    requires: [
      {
        kind: "representation",
        id: "factory.layout.v1",
        schemaId: "factory.layout",
        schemaRevision: "layout-r1",
      },
    ],
  });
  const assessment = registry.assess(current);
  assert.equal(assessment.status, "supported");
  assert.equal(assessment.requirements.length, 2);
});

test("extension assessment reports unsupported domains and dependencies", () => {
  const current = currentBlueprintRevision(blueprint());
  const empty = createBlueprintExtensionRegistry();
  const missing = empty.assess(current);
  assert.equal(missing.status, "unsupported");
  assert.equal(missing.issues.length, 2);
  assert.equal(empty.validate(current).status, "unsupported");

  const registry = createBlueprintExtensionRegistry();
  registry.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
    requires: [
      {
        kind: "domain",
        id: "factory.production",
        schemaRevision: "domain-r1",
      },
    ],
  });
  const withoutDomain = registry.assess(current);
  assert.equal(withoutDomain.status, "unsupported");
  assert.equal(
    withoutDomain.issues.some((issue) => issue.includes("domain")),
    true,
  );

  registry.register({
    kind: "domain",
    id: "factory.production",
    schemaRevision: "domain-r1",
  });
  assert.equal(registry.assess(current).status, "supported");
});

test("extension validation is unsupported without a validator and never executes", () => {
  const current = currentBlueprintRevision(blueprint());
  const registry = createBlueprintExtensionRegistry();
  registry.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
  });
  registry.register({
    kind: "domain",
    id: "factory.production",
    schemaRevision: "domain-r1",
  });
  const unsupported = registry.validate(current);
  assert.equal(unsupported.status, "unsupported");
  assert.equal(unsupported.unsupported.length, 2);

  let calls = 0;
  const validating = createBlueprintExtensionRegistry({
    validators: [
      {
        requirement: {
          kind: "representation",
          id: "factory.layout.v1",
          schemaId: "factory.layout",
          schemaRevision: "layout-r1",
        },
        validate() {
          calls += 1;
          return [];
        },
      },
      {
        requirement: {
          kind: "domain",
          id: "factory.production",
          schemaRevision: "domain-r1",
        },
        validate() {
          calls += 1;
          return ["line has no output"];
        },
      },
    ],
  });
  validating.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
  });
  validating.register({
    kind: "domain",
    id: "factory.production",
    schemaRevision: "domain-r1",
  });
  const result = validating.validate(current);
  assert.equal(result.status, "invalid");
  assert.deepEqual(result.findings, ["[domain] line has no output"]);
  assert.equal(calls, 2);
});

test("extension validators run per layer and report layer findings", () => {
  const current = currentBlueprintRevision(blueprint());
  let calls = 0;
  let receivedGameId: string | undefined;
  const registry = createBlueprintExtensionRegistry({
    validators: [
      {
        requirement: {
          kind: "representation",
          id: "factory.layout.v1",
          schemaId: "factory.layout",
          schemaRevision: "layout-r1",
        },
        layer: "envelope",
        validate() {
          calls += 1;
          return [];
        },
      },
      {
        requirement: {
          kind: "representation",
          id: "factory.layout.v1",
          schemaId: "factory.layout",
          schemaRevision: "layout-r1",
        },
        layer: "representation",
        validate() {
          calls += 1;
          return [];
        },
      },
      {
        requirement: {
          kind: "domain",
          id: "factory.production",
          schemaRevision: "domain-r1",
        },
        validate(_revision, context) {
          calls += 1;
          receivedGameId = context.applicability?.gameId;
          return ["line has no output"];
        },
      },
    ],
  });
  registry.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
  });
  registry.register({
    kind: "domain",
    id: "factory.production",
    schemaRevision: "domain-r1",
  });
  const result = registry.validate(current, {
    applicability: { gameId: "fixture-game" },
  });
  assert.equal(result.status, "invalid");
  assert.deepEqual(result.findings, ["[domain] line has no output"]);
  assert.equal(calls, 3);
  assert.equal(receivedGameId, "fixture-game");
});

test("descriptor metadata preserves applicability, limitations and source", () => {
  const registry = createBlueprintExtensionRegistry();
  registry.register({
    kind: "domain",
    id: "agriculture.irrigation",
    schemaRevision: "agri-r1",
    capabilities: ["coverage"],
    limitations: ["no drainage model"],
    applicability: {
      gameId: "fixture-game",
      gameVersion: "1.0",
      rulesVersion: "rules-r1",
    },
    source: {
      providerId: "knowledge",
      resourceType: "document",
      resourceId: "irrigation",
      revision: "k1",
    },
  });
  const requirement = {
    kind: "domain" as const,
    id: "agriculture.irrigation",
    schemaRevision: "agri-r1",
  };
  assert.deepEqual(registry.resolve(requirement), {
    status: "unsupported",
    compatibility: "unknown",
    reason: "applicability_unknown",
  });
  assert.deepEqual(
    registry.resolve(requirement, {
      applicability: { gameId: "other-game" },
    }),
    {
      status: "unsupported",
      compatibility: "unknown",
      reason: "applicability_mismatch",
    },
  );
  assert.equal(
    registry.resolve(requirement, {
      applicability: { gameId: "fixture-game", gameVersion: "1.0" },
    }).status,
    "unsupported",
  );
  const support = registry.resolve(requirement, {
    applicability: {
      gameId: "fixture-game",
      gameVersion: "1.0",
      rulesVersion: "rules-r1",
    },
  });
  assert.equal(support.status, "supported");
  assert.deepEqual(support.descriptor?.applicability, {
    gameId: "fixture-game",
    gameVersion: "1.0",
    rulesVersion: "rules-r1",
  });
  assert.deepEqual(support.descriptor?.limitations, ["no drainage model"]);
  assert.equal(support.descriptor?.source?.resourceId, "irrigation");
});

test("assessment and validation reject inapplicable extensions", () => {
  const representationRequirement = {
    kind: "representation" as const,
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
  };
  const domainRequirement = {
    kind: "domain" as const,
    id: "factory.production",
    schemaRevision: "domain-r1",
  };
  const registry = createBlueprintExtensionRegistry({
    validators: [
      {
        requirement: representationRequirement,
        validate: () => [],
      },
      {
        requirement: domainRequirement,
        validate: () => [],
      },
    ],
  });
  registry.register({
    ...representationRequirement,
    applicability: { gameId: "fixture-game" },
  });
  registry.register({
    ...domainRequirement,
    applicability: { gameId: "fixture-game", rulesVersion: "rules-r1" },
  });
  const current = currentBlueprintRevision(blueprint());
  const unknown = registry.assess(current);
  assert.equal(unknown.status, "unsupported");
  assert.ok(unknown.issues.some((issue) => issue.includes("unverified")));
  const mismatch = registry.assess(current, {
    applicability: { gameId: "other-game", rulesVersion: "rules-r1" },
  });
  assert.equal(mismatch.status, "unsupported");
  assert.ok(mismatch.issues.some((issue) => issue.includes("not applicable")));
  assert.equal(
    registry.validate(current, {
      applicability: { gameId: "fixture-game", rulesVersion: "rules-r1" },
    }).status,
    "supported",
  );
  assert.equal(registry.validate(current).status, "unsupported");
});

test("compatible revisions reuse the registered implementation validator", () => {
  const current = currentBlueprintRevision(blueprint());
  const registry = createBlueprintExtensionRegistry({
    validators: [
      {
        requirement: {
          kind: "representation",
          id: "factory.layout.v1",
          schemaId: "factory.layout",
          schemaRevision: "layout-r2",
        },
        validate: () => [],
      },
      {
        requirement: {
          kind: "domain",
          id: "factory.production",
          schemaRevision: "domain-r1",
        },
        validate: () => [],
      },
    ],
  });
  registry.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r2",
    compatibleRevisions: ["layout-r1"],
  });
  registry.register({
    kind: "domain",
    id: "factory.production",
    schemaRevision: "domain-r1",
  });
  const result = registry.validate(current);
  assert.equal(result.status, "supported");
});

test("one core accepts agriculture and production domain extensions", () => {
  const agriculture = createBlueprint({
    id: "blueprint-agri",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "irrigate field" },
      components: [],
      relations: [],
      representation: { kind: "planar-2d", frameRef: FRAME },
      domainExtension: {
        domainId: "agriculture.irrigation",
        schemaRevision: "agri-r1",
      },
      detailLevel: "conceptual",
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
  const registry = createBlueprintExtensionRegistry();
  registry.register({
    kind: "domain",
    id: "agriculture.irrigation",
    schemaRevision: "agri-r1",
  });
  assert.equal(
    registry.assess(currentBlueprintRevision(agriculture)).status,
    "supported",
  );
  registry.register({
    kind: "representation",
    id: "factory.layout.v1",
    schemaId: "factory.layout",
    schemaRevision: "layout-r1",
  });
  registry.register({
    kind: "domain",
    id: "factory.production",
    schemaRevision: "domain-r1",
  });
  assert.equal(
    registry.assess(currentBlueprintRevision(blueprint())).status,
    "supported",
  );
});

test("topology-only transport and mechanical domains share the core", () => {
  const transport = createBlueprint({
    id: "blueprint-transport",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "connect two docks" },
      components: [
        { id: "in", kind: "dock", label: "input" },
        { id: "out", kind: "dock", label: "output" },
      ],
      relations: [
        {
          id: "route",
          kind: "transports",
          fromComponentId: "in",
          toComponentId: "out",
        },
      ],
      representation: { kind: "topological", nodes: ["in", "out"] },
      domainExtension: {
        domainId: "transportation.network",
        schemaRevision: "transport-r1",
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
  const mechanical = createBlueprint({
    id: "blueprint-mechanical",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "assemble press" },
      components: [],
      relations: [],
      representation: { kind: "planar-2d", frameRef: FRAME },
      domainExtension: {
        domainId: "mechanical.assembly",
        schemaRevision: "mech-r1",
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
  const registry = createBlueprintExtensionRegistry();
  registry.register({
    kind: "domain",
    id: "transportation.network",
    schemaRevision: "transport-r1",
  });
  registry.register({
    kind: "domain",
    id: "mechanical.assembly",
    schemaRevision: "mech-r1",
  });
  assert.equal(
    registry.assess(currentBlueprintRevision(transport)).status,
    "supported",
  );
  assert.equal(
    registry.assess(currentBlueprintRevision(mechanical)).status,
    "supported",
  );
});

test("built-in blueprints validate without extension descriptors", () => {
  const blueprintValue = createBlueprint({
    id: "blueprint-built-in",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "workshop" },
      components: [],
      relations: [],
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
  const registry = createBlueprintExtensionRegistry();
  const result = registry.validate(
    currentBlueprintRevision(blueprintValue),
  );
  assert.deepEqual(result, {
    status: "supported",
    findings: [],
    unsupported: [],
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  canonicalJson,
  canonicalWorldPropertyValue,
  createWorldProviderIdentity,
  isBoundedJson,
  mapWorldEntityRef,
  normalizeWorldIdentity,
  parseWorldCallContext,
  parseWorldChangeQuery,
  parseWorldEntityReadInput,
  parseWorldEntityRef,
  parseWorldIdentity,
  parseWorldObjectRef,
  parseWorldObservation,
  parseWorldObservationBatch,
  parseWorldPropertyKey,
  parseWorldPropertyValue,
  parseWorldProviderIdentity,
  parseWorldRevisionQuery,
  parseWorldStateQuery,
  parseWorldSubjectRef,
  parseWorldUnknownQuery,
  type WorldExecutionObservationInput,
  worldFactScopeId,
  worldFactScopeKey,
  worldObservationFromExecutionResult,
  worldPropertyKeyText,
  worldRevisionNumber,
  worldRevisionToken,
  worldSubjectId,
  worldSubjectKey,
} from "@ludensagent/cognitive-resources/world";
import {
  worldFactAddressKey,
  worldPartitionKey,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  createWorldContractConsumer,
  worldConsumerIdentity,
} from "./consumers/world-contract-consumer/consumer.ts";

const WORLD = {
  worldId: "world-1",
  generation: "gen-1",
  adapterId: "adapter:fixture",
} as const;

function isInvalidInput(error: unknown): boolean {
  return (
    error instanceof DomainProviderError && error.code === "invalid_input"
  );
}

function assertInvalid(fn: () => unknown): void {
  assert.throws(fn, isInvalidInput);
}

function observation(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "assertion",
    observationId: "obs-1",
    world: WORLD,
    subject: {
      kind: "entity",
      worldId: "world-1",
      entityId: "player-1",
    },
    property: { namespace: "fixture", name: "health" },
    origin: "observed",
    observedAt: 1_000,
    recordedAt: 1_001,
    source: {
      kind: "direct_observation",
      recordedAt: 1_001,
      sourceId: "adapter:fixture",
    },
    evidenceRefs: [],
    value: { type: "number", value: 20, unit: "hp" },
    ...overrides,
  };
}

function retraction(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "retraction",
    observationId: "obs-retract-1",
    targetObservationId: "obs-1",
    world: WORLD,
    subject: {
      kind: "entity",
      worldId: "world-1",
      entityId: "player-1",
    },
    property: { namespace: "fixture", name: "health" },
    origin: "observed",
    recordedAt: 1_002,
    source: {
      kind: "direct_observation",
      recordedAt: 1_002,
      sourceId: "adapter:fixture",
    },
    evidenceRefs: [],
    ...overrides,
  };
}

test("provider identity binds the world domain explicitly", () => {
  const parsed = parseWorldProviderIdentity({
    providerId: "world:memory",
    domain: "world",
    implementationVersion: "1",
    contractVersion: "0.2.0",
  });
  assert.equal(parsed.domain, "world");
  assert.equal(parsed.providerId, "world:memory");

  assertInvalid(() =>
    parseWorldProviderIdentity({
      providerId: "memory:sqlite",
      domain: "memory",
      implementationVersion: "1",
      contractVersion: "0.2.0",
    }),
  );

  const created = createWorldProviderIdentity("world:sqlite", "1");
  assert.deepEqual(created, {
    providerId: "world:sqlite",
    domain: "world",
    implementationVersion: "1",
    contractVersion: "0.2.0",
  });
});

test("world identity normalizes generation and rejects unknown fields", () => {
  const parsed = parseWorldIdentity({
    worldId: "world-1",
    adapterId: "adapter:fixture",
  });
  assert.equal(parsed.generation, "default");

  const explicit = normalizeWorldIdentity(WORLD);
  assert.equal(explicit.generation, "gen-1");

  assertInvalid(() =>
    parseWorldIdentity({
      worldId: "world-1",
      adapterId: "adapter:fixture",
      extra: true,
    }),
  );
  assertInvalid(() =>
    parseWorldIdentity({ worldId: "", adapterId: "adapter:fixture" }),
  );
});

test("subject references inherit and enforce world generation", () => {
  const world = normalizeWorldIdentity(WORLD);
  const entity = parseWorldSubjectRef(
    { kind: "entity", worldId: "world-1", entityId: "player-1" },
    "subject",
    world,
  );
  assert.equal(entity.generation, "gen-1");
  assert.equal(entity.kind, "entity");

  const object = parseWorldSubjectRef(
    {
      kind: "object",
      worldId: "world-1",
      objectId: "container-1",
      generation: "gen-1",
    },
    "subject",
    world,
  );
  assert.equal(object.kind, "object");

  assertInvalid(() =>
    parseWorldSubjectRef(
      {
        kind: "entity",
        worldId: "world-1",
        entityId: "player-1",
        generation: "gen-2",
      },
      "subject",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldSubjectRef(
      { kind: "entity", worldId: "world-2", entityId: "player-1" },
      "subject",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldSubjectRef(
      { kind: "entity", worldId: "world-1", entityId: "p", entityId2: "x" },
      "subject",
      world,
    ),
  );
});

test("native entity identity is mapped and generation-scoped", () => {
  const world = normalizeWorldIdentity(WORLD);
  const mapped = mapWorldEntityRef({
    world: WORLD,
    entityId: "player-1",
    native: {
      adapterId: "adapter:fixture",
      nativeEntityId: "42",
      idStability: "session",
      nativeRevision: "epoch-3",
    },
  });
  assert.equal(mapped.generation, "gen-1");
  assert.equal(mapped.nativeIdentity?.nativeEntityId, "42");
  assert.equal(mapped.nativeIdentity?.generation, "gen-1");
  assert.equal(mapped.nativeIdentity?.idStability, "session");

  const withRefs = mapWorldEntityRef({
    world: WORLD,
    entityId: "player-1",
    native: {
      adapterId: "adapter:fixture",
      nativeEntityId: "42",
      idStability: "stable",
    },
    nativeRef: {
      providerId: "adapter:fixture",
      resourceType: "entity",
      resourceId: "native-1",
    },
    locationRef: {
      providerId: "adapter:fixture",
      resourceType: "location",
      resourceId: "loc-1",
    },
  });
  assert.equal(withRefs.nativeRef?.resourceId, "native-1");
  assert.equal(withRefs.locationRef?.resourceId, "loc-1");

  assert.throws(
    () =>
      mapWorldEntityRef({
        world: WORLD,
        entityId: "",
        native: {
          adapterId: "adapter:fixture",
          nativeEntityId: "42",
          idStability: "stable",
        },
      }),
    /non-empty/,
  );
  assert.throws(
    () =>
      mapWorldEntityRef({
        world: WORLD,
        entityId: "player-1",
        native: {
          adapterId: "adapter:other",
          nativeEntityId: "42",
          idStability: "stable",
        },
      }),
    /adapter/,
  );
  assert.throws(
    () =>
      mapWorldEntityRef({
        world: WORLD,
        entityId: "player-1",
        native: {
          adapterId: "adapter:fixture",
          nativeEntityId: "42",
          generation: "gen-2",
          idStability: "stable",
        },
      }),
    /generation/,
  );

  const parsed = parseWorldEntityRef(
    {
      kind: "entity",
      worldId: "world-1",
      entityId: "player-1",
      nativeIdentity: {
        adapterId: "adapter:fixture",
        nativeEntityId: "42",
        idStability: "stable",
      },
    },
    "entity",
    world,
  );
  assert.equal(parsed.nativeIdentity?.generation, "gen-1");

  const parsedRefs = parseWorldEntityRef(
    {
      kind: "entity",
      worldId: "world-1",
      entityId: "player-1",
      nativeRef: {
        providerId: "adapter:fixture",
        resourceType: "entity",
        resourceId: "native-1",
      },
      locationRef: {
        providerId: "adapter:fixture",
        resourceType: "location",
        resourceId: "loc-1",
      },
    },
    "entity",
    world,
  );
  assert.equal(parsedRefs.nativeRef?.resourceId, "native-1");
  assert.equal(parsedRefs.locationRef?.resourceId, "loc-1");

  assertInvalid(() =>
    parseWorldEntityRef(
      {
        kind: "entity",
        worldId: "world-1",
        entityId: "player-1",
        nativeIdentity: {
          adapterId: "adapter:other",
          nativeEntityId: "42",
          idStability: "stable",
        },
      },
      "entity",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldEntityRef(
      {
        kind: "entity",
        worldId: "world-1",
        entityId: "player-1",
        nativeIdentity: {
          adapterId: "adapter:fixture",
          nativeEntityId: "42",
          generation: "gen-2",
          idStability: "stable",
        },
      },
      "entity",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldEntityRef(
      {
        kind: "entity",
        worldId: "world-1",
        entityId: "player-1",
        nativeIdentity: {
          adapterId: "adapter:fixture",
          nativeEntityId: "42",
          idStability: "permanent",
        },
      },
      "entity",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldObjectRef(
      {
        kind: "object",
        worldId: "world-1",
        objectId: "container-1",
        nativeIdentity: {
          adapterId: "adapter:fixture",
          nativeEntityId: "42",
          idStability: "stable",
        },
      },
      "object",
      world,
    ),
  );
});

test("subject, property, scope and storage keys are canonical", () => {
  const world = normalizeWorldIdentity(WORLD);
  const entity = parseWorldEntityRef(
    { kind: "entity", worldId: "world-1", entityId: "player-1" },
    "entity",
    world,
  );
  const object = parseWorldObjectRef(
    { kind: "object", worldId: "world-1", objectId: "container-1" },
    "object",
    world,
  );
  const property = { namespace: "fixture", name: "health" };

  assert.equal(worldSubjectId(entity), "player-1");
  assert.equal(worldSubjectId(object), "container-1");
  assert.equal(worldSubjectKey(entity), "entity:player-1");
  assert.equal(worldPropertyKeyText(property), "fixture:health");
  assert.equal(worldFactScopeId({ type: "world", worldId: "world-1" }), "world-1");
  assert.equal(worldFactScopeId({ type: "agent", agentId: "agent-1" }), "agent-1");
  assert.equal(worldFactScopeId({ type: "session", sessionId: "s-1" }), "s-1");
  assert.equal(
    worldFactScopeKey({ type: "world", worldId: "world-1" }),
    "world:world-1",
  );

  const partition = {
    scope: { type: "world", worldId: "world-1" } as const,
    worldId: "world-1",
    generation: "gen-1",
  };
  assert.equal(
    worldPartitionKey(partition),
    "world:world-1\u0000world-1\u0000gen-1",
  );
  assert.equal(
    worldFactAddressKey({
      ...partition,
      subject: entity,
      property,
    }),
    "world:world-1\u0000world-1\u0000gen-1\u0000entity\u0000player-1\u0000fixture:health",
  );

  assert.equal(
    canonicalJson({ b: 1, a: [true, null] }),
    '{"a":[true,null],"b":1}',
  );
});

test("property canonicalization and JSON bounds cover all value branches", () => {
  assert.equal(canonicalJson(undefined), "null");
  assert.equal(canonicalJson(Number.NaN), "null");
  assert.equal(
    canonicalWorldPropertyValue({
      type: "reference",
      value: {
        providerId: "world:fixture",
        resourceType: "entity",
        resourceId: "player-1",
      },
    }),
    '{"t":"reference","v":{"providerId":"world:fixture","resourceId":"player-1","resourceType":"entity"}}',
  );

  assert.equal(isBoundedJson(new Date()), false);
  const withSymbol = { ok: true };
  Object.defineProperty(withSymbol, Symbol("x"), { value: 1 });
  assert.equal(isBoundedJson(withSymbol), false);
  assert.equal(isBoundedJson({ ["k".repeat(129)]: true }), false);
  assert.equal(isBoundedJson(() => true), false);
  assert.equal(isBoundedJson(Array.from({ length: 300 }, () => 1)), false);
  assert.equal(isBoundedJson({ a: [1, "x", null, true, 2.5] }), true);
});

test("parsers reject malformed shapes and accept bounded optional fields", () => {
  const world = normalizeWorldIdentity(WORLD);
  const derivation = {
    ruleId: "fixture-rule",
    ruleVersion: "1",
    inputRefs: [
      {
        providerId: "world:fixture",
        resourceType: "assertion",
        resourceId: "obs-0",
      },
    ],
  };

  assertInvalid(() => parseWorldIdentity(null));
  assertInvalid(() => parseWorldIdentity(new Date()));
  assertInvalid(() =>
    parseWorldIdentity({
      worldId: "world-1",
      adapterId: "adapter:fixture",
      [Symbol("extra")]: true,
    }),
  );
  assertInvalid(() =>
    parseWorldStateQuery({ world: WORLD, subjects: "not-an-array" }),
  );
  assertInvalid(() =>
    parseWorldStateQuery({
      world: WORLD,
      origins: ["observed", "observed"],
    }),
  );
  assertInvalid(() =>
    parseWorldStateQuery({ world: WORLD, origins: ["guessed"] }),
  );
  assertInvalid(() =>
    parseWorldStateQuery({ world: WORLD, freshness: ["forever"] }),
  );

  const optionalQuery = parseWorldStateQuery({
    world: WORLD,
    origins: ["observed"],
    freshness: ["current"],
    statuses: ["known"],
    cursor: "cursor-1",
    limit: 2,
    maxBytes: 100,
  });
  assert.equal(optionalQuery.origins?.length, 1);
  assert.equal(optionalQuery.freshness?.length, 1);
  assert.equal(optionalQuery.statuses?.length, 1);
  assert.equal(optionalQuery.cursor, "cursor-1");
  assert.equal(optionalQuery.limit, 2);
  assert.equal(optionalQuery.maxBytes, 100);

  assertInvalid(() =>
    parseWorldObservationBatch({
      world: { ...WORLD, gameId: "game-1" },
      observations: [observation({ world: { ...WORLD, gameId: "game-2" } })],
    }),
  );
  assertInvalid(() =>
    parseWorldObservationBatch({
      world: { ...WORLD, edition: "edition-1" },
      observations: [observation({ world: { ...WORLD, edition: "edition-2" } })],
    }),
  );
  assertInvalid(() =>
    parseWorldObservationBatch({
      world: { ...WORLD, environmentRevision: "env-1" },
      observations: [
        observation({ world: { ...WORLD, environmentRevision: "env-2" } }),
      ],
    }),
  );
  assertInvalid(() =>
    parseWorldObservationBatch({
      world: WORLD,
      observations: [observation({ world: { ...WORLD, worldId: "world-2" } })],
    }),
  );

  assertInvalid(() =>
    parseWorldSubjectRef({ kind: "thing", worldId: "world-1" }, "subject", world),
  );
  assertInvalid(() =>
    parseWorldEntityRef(
      { kind: "object", worldId: "world-1", entityId: "entity-1" },
      "entity",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldObjectRef(
      { kind: "entity", worldId: "world-1", objectId: "object-1" },
      "object",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({ type: "boolean", value: "yes" }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({ type: "enum", value: "" }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({ type: "reference", value: {} }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({ type: "null", extra: true }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({ type: "json", schemaId: "fixture:v1" }),
  );
  const throwingJson: unknown[] & { toJSON?: () => never } = [1];
  throwingJson.toJSON = () => {
    throw new Error("cannot serialize");
  };
  assertInvalid(() =>
    parseWorldPropertyValue({
      type: "json",
      schemaId: "fixture:v1",
      value: throwingJson,
    }),
  );
  const throwingBatch: unknown[] & { toJSON?: () => never } = [
    observation(),
  ];
  throwingBatch.toJSON = () => {
    throw new Error("cannot serialize");
  };
  assertInvalid(() =>
    parseWorldObservationBatch({ world: WORLD, observations: throwingBatch }),
  );
  assertInvalid(() =>
    parseWorldObservation(
      observation({
        applicability: { validFrom: 10, validUntil: 5 },
      }),
      "observation",
      world,
    ),
  );
  const applicabilityOnly = parseWorldObservation(
    observation({ applicability: { validFrom: 900 } }),
    "observation",
    world,
  );
  assert.equal(applicabilityOnly.applicability?.validFrom, 900);
  assert.equal(applicabilityOnly.applicability?.conditions, undefined);
  assertInvalid(() =>
    parseWorldObservation(
      observation({
        applicability: { conditions: "not-an-array" },
      }),
      "observation",
      world,
    ),
  );

  const full = parseWorldObservation(
    observation({
      assertedAt: 1_000,
      sourceRevision: "rev-1",
      sourceSequence: 7,
      confidence: { kind: "qualitative", level: "high" },
      applicability: {
        validFrom: 900,
        validUntil: 2_000,
        conditions: ["day"],
      },
      idempotencyKey: "idem-1",
      supersedesObservationId: "obs-0",
      evidenceRefs: [
        {
          id: "evidence-1",
          source: {
            providerId: "adapter:fixture",
            resourceType: "observation",
            resourceId: "obs-0",
          },
          relation: "observed_at",
          excerpt: "seen",
        },
      ],
    }),
    "observation",
    world,
  );
  assert.equal(full.kind, "assertion");
  assert.equal(full.sourceSequence, 7);
  assert.equal(full.evidenceRefs.length, 1);
  assert.equal(full.applicability?.conditions?.length, 1);

  assertInvalid(() =>
    parseWorldObservation(
      observation({
        origin: "derived",
        source: { kind: "system_generated", recordedAt: 1_000 },
        derivation: { ...derivation, inputRefs: [] },
      }),
      "observation",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldObservation(
      observation({
        origin: "derived",
        source: { kind: "adapter_report", recordedAt: 1_000 },
        derivation,
      }),
      "observation",
      world,
    ),
  );
  assertInvalid(() =>
    parseWorldObservation(observation({ origin: "guessed" }), "observation", world),
  );
  assertInvalid(() =>
    parseWorldObservation(retraction({ derivation }), "observation", world),
  );
  assertInvalid(() =>
    parseWorldObservation(
      retraction({
        origin: "derived",
        source: { kind: "system_generated", recordedAt: 1_002 },
        derivation,
      }),
      "observation",
      world,
    ),
  );

  const direct = parseWorldObservation(observation(), "observation");
  assert.equal(direct.world.generation, "gen-1");

  const nativeOnly = parseWorldEntityRef({
    kind: "entity",
    worldId: "world-1",
    entityId: "entity-1",
    nativeIdentity: {
      adapterId: "adapter:fixture",
      nativeEntityId: "7",
      idStability: "unknown",
    },
  });
  assert.equal(nativeOnly.generation, "default");
  assert.equal(nativeOnly.nativeIdentity?.generation, "default");

  const read = parseWorldEntityReadInput({
    world: WORLD,
    entity: { kind: "entity", worldId: "world-1", entityId: "player-1" },
    properties: [{ namespace: "fixture", name: "health" }],
    limit: 2,
    maxBytes: 100,
  });
  assert.equal(read.properties?.length, 1);

  const changes = parseWorldChangeQuery({
    world: WORLD,
    sinceRevision: "r1",
    untilRevision: "r2",
    since: 1,
    until: 2,
    subjects: [{ kind: "entity", worldId: "world-1", entityId: "player-1" }],
    kinds: ["property_changed"],
    limit: 2,
    cursor: "cursor-1",
  });
  assert.equal(changes.kinds?.length, 1);
  assert.equal(changes.cursor, "cursor-1");

  const unknown = parseWorldUnknownQuery({
    world: WORLD,
    subjects: [{ kind: "entity", worldId: "world-1", entityId: "player-1" }],
    properties: [{ namespace: "fixture", name: "health" }],
    limit: 2,
    cursor: "cursor-1",
  });
  assert.equal(unknown.subjects?.length, 1);
  assert.equal(unknown.cursor, "cursor-1");
});

test("bare queries and optional branches stay bounded", () => {
  const world = normalizeWorldIdentity(WORLD);
  const bare = parseWorldStateQuery({ world: WORLD });
  assert.equal(bare.subjects, undefined);
  assert.equal(bare.locationRefs, undefined);
  assert.equal(parseWorldChangeQuery({ world: WORLD }).kinds, undefined);
  assert.equal(parseWorldUnknownQuery({ world: WORLD }).subjects, undefined);
  const read = parseWorldEntityReadInput({
    world: WORLD,
    entity: { kind: "entity", worldId: "world-1", entityId: "player-1" },
  });
  assert.equal(read.properties, undefined);
  assert.equal(read.limit, undefined);

  const batch = parseWorldObservationBatch({
    world: WORLD,
    observations: [],
    cursor: "cursor-1",
  });
  assert.equal(batch.cursor, "cursor-1");

  const object = parseWorldObjectRef({
    kind: "object",
    worldId: "world-1",
    objectId: "container-1",
  });
  assert.equal(object.generation, "default");

  assert.equal(
    parseWorldPropertyValue({ type: "number", value: 1 }).type,
    "number",
  );
  assert.equal(
    parseWorldPropertyValue({ type: "enum", value: "hostile" }).type,
    "enum",
  );

  const applicability = parseWorldObservation(
    observation({ applicability: { validUntil: 2_000 } }),
    "observation",
    world,
  );
  assert.equal(applicability.applicability?.validUntil, 2_000);

  assertInvalid(() =>
    parseWorldObservation(
      observation({
        origin: "derived",
        source: { kind: "system_generated", recordedAt: 1_000 },
        derivation: {
          ruleId: "fixture-rule",
          ruleVersion: "1",
          inputRefs: Array.from({ length: 17 }, (_, index) => ({
            providerId: "world:fixture",
            resourceType: "assertion",
            resourceId: `obs-${index}`,
          })),
        },
      }),
      "observation",
      world,
    ),
  );
});

test("property keys and values are typed and bounded", () => {
  assert.deepEqual(
    parseWorldPropertyKey({ namespace: "fixture", name: "health" }),
    { namespace: "fixture", name: "health" },
  );
  assertInvalid(() =>
    parseWorldPropertyKey({ namespace: "fixture:", name: "health" }),
  );
  assertInvalid(() =>
    parseWorldPropertyKey({ namespace: "fixture", name: "he alth" }),
  );
  assertInvalid(() =>
    parseWorldPropertyKey({ namespace: "fixture", name: "", extra: 1 }),
  );

  const cases: readonly {
    readonly label: string;
    readonly input: Record<string, unknown>;
    readonly canonical: string;
  }[] = [
    { label: "null", input: { type: "null" }, canonical: "null" },
    {
      label: "boolean",
      input: { type: "boolean", value: true },
      canonical: '{"t":"boolean","v":true}',
    },
    {
      label: "number",
      input: { type: "number", value: 3.5, unit: "hp" },
      canonical: '{"t":"number","u":"hp","v":3.5}',
    },
    {
      label: "string",
      input: { type: "string", value: "ok" },
      canonical: '{"t":"string","v":"ok"}',
    },
    {
      label: "enum",
      input: { type: "enum", value: "hostile", namespace: "fixture" },
      canonical: '{"n":"fixture","t":"enum","v":"hostile"}',
    },
    {
      label: "json",
      input: { type: "json", schemaId: "fixture:v1", value: { a: 1 } },
      canonical:
        '{"s":"fixture:v1","t":"json","v":"{\\"a\\":1}"}',
    },
  ];
  for (const item of cases) {
    const parsed = parseWorldPropertyValue(item.input);
    assert.equal(
      canonicalWorldPropertyValue(parsed),
      item.canonical,
      item.label,
    );
  }

  const referenceValue = parseWorldPropertyValue({
    type: "reference",
    value: {
      providerId: "world:fixture",
      resourceType: "entity",
      resourceId: "player-1",
    },
  });
  assert.equal(referenceValue.type, "reference");

  assertInvalid(() =>
    parseWorldPropertyValue({ type: "number", value: Number.NaN }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({ type: "string", value: "x".repeat(2_049) }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({
      type: "json",
      schemaId: "fixture:v1",
      value: {
        a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } },
      },
    }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({
      type: "json",
      schemaId: "fixture:v1",
      value: Array.from({ length: 200 }, () => "x".repeat(64)),
    }),
  );
  assertInvalid(() =>
    parseWorldPropertyValue({ type: "number", value: 1, extra: true }),
  );
});

test("observation origin must match provenance and derivation rules", () => {
  const observed = parseWorldObservation(
    observation(),
    "observation",
    normalizeWorldIdentity(WORLD),
  );
  assert.equal(observed.kind, "assertion");
  assert.equal(observed.origin, "observed");

  const reported = parseWorldObservation(
    observation({
      origin: "reported",
      source: {
        kind: "execution_result",
        recordedAt: 1_001,
        sourceId: "l4:execution",
      },
    }),
    "observation",
    normalizeWorldIdentity(WORLD),
  );
  assert.equal(reported.origin, "reported");

  const derived = parseWorldObservation(
    observation({
      origin: "derived",
      source: {
        kind: "system_generated",
        recordedAt: 1_001,
        sourceId: "rule:fixture",
      },
      derivation: {
        ruleId: "fixture-rule",
        ruleVersion: "1",
        inputRefs: [
          {
            providerId: "world:fixture",
            resourceType: "assertion",
            resourceId: "obs-0",
          },
        ],
      },
    }),
    "observation",
    normalizeWorldIdentity(WORLD),
  );
  assert.equal(derived.kind, "assertion");
  assert.equal(derived.origin, "derived");

  const inferred = parseWorldObservation(
    observation({
      origin: "inferred",
      source: {
        kind: "model_inference",
        recordedAt: 1_001,
        sourceId: "model:fixture",
      },
    }),
    "observation",
    normalizeWorldIdentity(WORLD),
  );
  assert.equal(inferred.origin, "inferred");

  assertInvalid(() =>
    parseWorldObservation(
      observation({
        origin: "observed",
        source: {
          kind: "model_inference",
          recordedAt: 1_001,
        },
      }),
      "observation",
      normalizeWorldIdentity(WORLD),
    ),
  );
  assertInvalid(() =>
    parseWorldObservation(
      observation({
        origin: "derived",
        source: {
          kind: "system_generated",
          recordedAt: 1_001,
        },
      }),
      "observation",
      normalizeWorldIdentity(WORLD),
    ),
  );
  assertInvalid(() =>
    parseWorldObservation(
      observation({
        origin: "inferred",
        source: {
          kind: "model_inference",
          recordedAt: 1_001,
        },
        derivation: {
          ruleId: "r",
          ruleVersion: "1",
          inputRefs: [
            {
              providerId: "world:fixture",
              resourceType: "assertion",
              resourceId: "obs-0",
            },
          ],
        },
      }),
      "observation",
      normalizeWorldIdentity(WORLD),
    ),
  );
  assertInvalid(() =>
    parseWorldObservation(
      observation({ observedAt: -1 }),
      "observation",
      normalizeWorldIdentity(WORLD),
    ),
  );
});

test("retractions target an assertion and carry no value", () => {
  const parsed = parseWorldObservation(
    retraction(),
    "observation",
    normalizeWorldIdentity(WORLD),
  );
  assert.equal(parsed.kind, "retraction");

  assertInvalid(() =>
    parseWorldObservation(
      retraction({ value: { type: "null" } }),
      "observation",
      normalizeWorldIdentity(WORLD),
    ),
  );
  assertInvalid(() =>
    parseWorldObservation(
      retraction({ targetObservationId: "obs-retract-1" }),
      "observation",
      normalizeWorldIdentity(WORLD),
    ),
  );
  assertInvalid(() =>
    parseWorldObservation(
      retraction({ supersedesObservationId: "obs-1" }),
      "observation",
      normalizeWorldIdentity(WORLD),
    ),
  );
});

test("batch validates limits and a single world", () => {
  const empty = parseWorldObservationBatch({ world: WORLD, observations: [] });
  assert.equal(empty.observations.length, 0);

  const one = parseWorldObservationBatch({
    world: WORLD,
    observations: [observation()],
  });
  assert.equal(one.observations.length, 1);

  const inherited = parseWorldObservationBatch({
    world: WORLD,
    observations: [
      observation({
        world: { worldId: "world-1", adapterId: "adapter:fixture" },
      }),
      observation({
        observationId: "obs-2",
        world: { worldId: "world-1", generation: "gen-1" },
      }),
    ],
  });
  assert.equal(inherited.observations[0]?.world.generation, "gen-1");
  assert.equal(inherited.observations[1]?.world.adapterId, "adapter:fixture");

  assertInvalid(() =>
    parseWorldObservationBatch({
      world: WORLD,
      observations: new Array<unknown>(3),
    }),
  );
  const withExtra = [observation()] as unknown[] & { extra?: boolean };
  withExtra.extra = true;
  assertInvalid(() =>
    parseWorldObservationBatch({ world: WORLD, observations: withExtra }),
  );
  const withSymbol = [observation()];
  Object.defineProperty(withSymbol, Symbol("extra"), { value: true });
  assertInvalid(() =>
    parseWorldObservationBatch({ world: WORLD, observations: withSymbol }),
  );

  assertInvalid(() =>
    parseWorldObservationBatch({
      world: WORLD,
      observations: [
        observation({
          world: { ...WORLD, generation: "gen-2" },
        }),
      ],
    }),
  );
  assertInvalid(() =>
    parseWorldObservationBatch({
      world: WORLD,
      observations: [
        observation({
          world: { ...WORLD, adapterId: "adapter:other" },
        }),
      ],
    }),
  );
  assertInvalid(() =>
    parseWorldObservationBatch({
      world: WORLD,
      observations: Array.from({ length: 257 }, (_, index) =>
        observation({ observationId: `obs-${index}` }),
      ),
    }),
  );

  const largeJson = Array.from({ length: 200 }, () => "x".repeat(64));
  assertInvalid(() =>
    parseWorldObservationBatch({
      world: WORLD,
      observations: Array.from({ length: 100 }, (_, index) =>
        observation({
          observationId: `obs-large-${index}`,
          value: {
            type: "json",
            schemaId: "fixture:v1",
            value: largeJson,
          },
        }),
      ),
    }),
  );
});

test("bounded queries reject oversized inputs and cross-world subjects", () => {
  const world = normalizeWorldIdentity(WORLD);
  const query = parseWorldStateQuery({
    world: WORLD,
    subjects: [{ kind: "entity", worldId: "world-1", entityId: "player-1" }],
    properties: [{ namespace: "fixture", name: "health" }],
    locationRefs: [
      {
        providerId: "adapter:fixture",
        resourceType: "location",
        resourceId: "loc-1",
      },
    ],
    text: "player",
    limit: 8,
    maxBytes: 4_096,
  });
  assert.equal(query.limit, 8);
  assert.equal(query.subjects?.length, 1);
  assert.equal(query.locationRefs?.length, 1);

  assertInvalid(() => parseWorldStateQuery({ world: WORLD, limit: 0 }));
  assertInvalid(() => parseWorldStateQuery({ world: WORLD, limit: 129 }));
  assertInvalid(() =>
    parseWorldStateQuery({ world: WORLD, text: "x".repeat(257) }),
  );
  assertInvalid(() =>
    parseWorldStateQuery({
      world: WORLD,
      locationRefs: Array.from({ length: 17 }, (_, index) => ({
        providerId: "adapter:fixture",
        resourceType: "location",
        resourceId: `loc-${index}`,
      })),
    }),
  );
  assertInvalid(() =>
    parseWorldStateQuery({
      world: WORLD,
      subjects: [{ kind: "entity", worldId: "world-2", entityId: "p" }],
    }),
  );
  assertInvalid(() =>
    parseWorldStateQuery({ world: WORLD, statuses: ["bogus"] }),
  );

  const revisionQuery = parseWorldRevisionQuery({
    world: WORLD,
    revision: "r5",
  });
  assert.equal(revisionQuery.revision, "r5");
  assertInvalid(() =>
    parseWorldRevisionQuery({ world: WORLD, revision: "r01" }),
  );
  assertInvalid(() =>
    parseWorldRevisionQuery({ world: WORLD, revision: "latest" }),
  );

  assertInvalid(() =>
    parseWorldChangeQuery({ world: WORLD, since: 10, until: 5 }),
  );
  assertInvalid(() =>
    parseWorldChangeQuery({ world: WORLD, sinceRevision: "foreign" }),
  );
  assertInvalid(() =>
    parseWorldChangeQuery({ world: WORLD, kinds: ["bogus"] }),
  );
  assert.equal(
    parseWorldChangeQuery({ world: WORLD, maxBytes: 100 }).maxBytes,
    100,
  );
  assert.equal(
    parseWorldUnknownQuery({ world: WORLD, maxBytes: 100 }).maxBytes,
    100,
  );
  assertInvalid(() =>
    parseWorldChangeQuery({ world: WORLD, maxBytes: 0 }),
  );
  assertInvalid(() =>
    parseWorldUnknownQuery({ world: WORLD, maxBytes: 0 }),
  );

  assertInvalid(() =>
    parseWorldEntityReadInput({
      world: WORLD,
      entity: { kind: "object", worldId: "world-1", objectId: "c-1" },
    }),
  );
  assertInvalid(() =>
    parseWorldUnknownQuery({ world: WORLD, limit: 0 }),
  );

  const controller = new AbortController();
  const worldContext = parseWorldCallContext({
    scope: { type: "world", worldId: "world-1" },
    actorId: "agent-1",
    signal: controller.signal,
  });
  assert.equal(worldContext.factScope.type, "world");
  assert.equal(worldContext.signal, controller.signal);
  const agentContext = parseWorldCallContext({
    scope: { type: "agent", agentId: "agent-1" },
  });
  assert.equal(agentContext.factScope.type, "agent");
  const sessionContext = parseWorldCallContext({
    scope: { type: "session", sessionId: "session-1" },
  });
  assert.equal(sessionContext.factScope.type, "session");

  assertInvalid(() =>
    parseWorldCallContext({ scope: { type: "global" } }),
  );
  assertInvalid(() =>
    parseWorldCallContext({
      scope: { type: "project", projectId: "project-1" },
    }),
  );
  assertInvalid(() =>
    parseWorldCallContext({
      scope: { type: "adapter", adapterId: "adapter-1" },
    }),
  );
  assertInvalid(() =>
    parseWorldCallContext({
      scope: { type: "world", worldId: "world-1" },
      signal: { aborted: false },
    }),
  );
  assertInvalid(() =>
    parseWorldCallContext({
      scope: { type: "world", worldId: "world-1" },
      signal: null,
    }),
  );

  assert.equal(world.generation, "gen-1");
});

test("revision tokens are opaque and validated", () => {
  assert.equal(worldRevisionToken(0), "r0");
  assert.equal(worldRevisionToken(42), "r42");
  assert.equal(worldRevisionNumber("r0"), 0);
  assert.equal(worldRevisionNumber("r42"), 42);
  assert.equal(worldRevisionNumber("r01"), null);
  assert.equal(worldRevisionNumber("latest"), null);
  assert.equal(worldRevisionNumber("r-1"), null);
  assert.equal(worldRevisionNumber("r9007199254740992"), null);
});

test("execution result evidence maps to a reported observation", () => {
  const base = {
    world: WORLD,
    subject: {
      kind: "entity" as const,
      worldId: "world-1",
      generation: "gen-1",
      entityId: "player-1",
    },
    property: { namespace: "fixture", name: "health" },
    value: { type: "number" as const, value: 20 },
    recordedAt: 1_002,
  } satisfies Omit<
    WorldExecutionObservationInput,
    "observationId" | "evidence"
  >;

  const mapped = worldObservationFromExecutionResult({
    ...base,
    observationId: "exec-obs",
    evidence: {
      executionId: "exec-1",
      status: "completed",
      effect: "occurred",
      capability: "fixture:place",
      observedAt: 1_000,
      assertedAt: 1_001,
      evidenceRefs: [
        {
          id: "evidence-1",
          source: {
            providerId: "adapter:fixture",
            resourceType: "evidence",
            resourceId: "evidence-1",
          },
          relation: "observed_at",
        },
      ],
    },
    idempotencyKey: "idem-1",
    sourceSequence: 3,
    sourceRevision: "rev-1",
    confidence: { kind: "qualitative", level: "medium" },
    applicability: { validFrom: 900 },
    supersedesObservationId: "obs-0",
  });

  assert.equal(mapped.origin, "reported");
  assert.equal(mapped.source.kind, "execution_result");
  assert.equal(mapped.source.sourceId, "execution:exec-1");
  assert.equal(mapped.source.method, "fixture:place");
  assert.equal(mapped.evidenceRefs.length, 1);
  assert.equal(mapped.sourceSequence, 3);
  assert.equal(mapped.sourceRevision, "rev-1");
  assert.equal(mapped.confidence?.kind, "qualitative");
  assert.equal(mapped.applicability?.validFrom, 900);
  assert.equal(mapped.supersedesObservationId, "obs-0");

  const minimal = worldObservationFromExecutionResult({
    ...base,
    observationId: "exec-min",
    evidence: {
      executionId: "exec-min",
      status: "unknown",
      effect: "did_not_occur",
    },
  });
  assert.equal(minimal.observedAt, undefined);
  assert.equal(minimal.assertedAt, undefined);
  assert.equal(minimal.source.method, undefined);
  assert.equal(minimal.evidenceRefs.length, 0);
  assert.equal(minimal.idempotencyKey, undefined);
  assert.equal(minimal.sourceSequence, undefined);
  assert.equal(minimal.sourceRevision, undefined);
  assert.equal(minimal.confidence, undefined);
  assert.equal(minimal.applicability, undefined);
  assert.equal(minimal.supersedesObservationId, undefined);

  const invalidCases: readonly {
    readonly label: string;
    readonly input: WorldExecutionObservationInput;
    readonly pattern: RegExp;
  }[] = [
    {
      label: "missing execution id",
      input: {
        ...base,
        observationId: "exec-bad-id",
        evidence: {
          executionId: "",
          status: "completed",
          effect: "occurred",
        },
      },
      pattern: /execution id/,
    },
    {
      label: "invalid status",
      input: {
        ...base,
        observationId: "exec-bad-status",
        evidence: {
          executionId: "exec-1",
          status: "bogus" as never,
          effect: "occurred",
        },
      },
      pattern: /status/,
    },
    {
      label: "cancelled cannot claim occurred",
      input: {
        ...base,
        observationId: "exec-cancelled",
        evidence: {
          executionId: "exec-cancelled",
          status: "cancelled",
          effect: "occurred",
        },
      },
      pattern: /failed or cancelled/,
    },
    {
      label: "invalid effect",
      input: {
        ...base,
        observationId: "exec-effect",
        evidence: {
          executionId: "exec-effect",
          status: "completed",
          effect: "bogus" as never,
        },
      },
      pattern: /effect/,
    },
  ];
  for (const item of invalidCases) {
    assert.throws(
      () => worldObservationFromExecutionResult(item.input),
      item.pattern,
      item.label,
    );
  }
});

test("fake consumer compiles and returns bounded empty results", async () => {
  const provider = createWorldContractConsumer();
  assert.equal(provider.identity.domain, "world");
  assert.deepEqual(provider.identity, worldConsumerIdentity);
  assert.equal(provider.identity.contractVersion, "0.2.0");

  const health = await provider.health();
  assert.equal(health.status, "unavailable");

  const current = await provider.getCurrent(
    { world: WORLD },
    { scope: { type: "world", worldId: "world-1" } },
  );
  assert.equal(current.revision, "r0");
  assert.equal(current.items.length, 0);
  assert.equal(current.diagnostics.completeness, "complete");

  const ingested = await provider.ingest(
    { world: WORLD, observations: [] },
    { scope: { type: "world", worldId: "world-1" } },
  );
  assert.equal(ingested.results.length, 0);
  assert.equal(ingested.revision, "r0");
});

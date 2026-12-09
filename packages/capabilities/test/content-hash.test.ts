import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  computeContentHash,
  contentHashOfDefinition,
  RegistryError,
} from "@ludensagent/capabilities/registry";
import {
  canonicalizeJson,
  withContentHash,
} from "@ludensagent/capabilities/registry/content-hash";
import type {
  SkillDefinition,
  SkillDefinitionInput,
} from "@ludensagent/capabilities/registry";

import { expectInvalidInput, fixtureHash } from "./helpers.ts";

const scanRef: SkillRef = {
  namespace: "fixture.game",
  skillId: "scan",
  version: "1.0.0",
  contentHash: fixtureHash("1"),
};

const placeRef: SkillRef = {
  namespace: "fixture.game",
  skillId: "place",
  version: "1.0.0",
  contentHash: fixtureHash("2"),
};

const baseDefinition = {
  kind: "base",
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "exact",
    scheme: "fixture-build",
    value: "r1",
  },
  description: "Move to a block.",
  inputContract: { id: "fixture.move.input", version: "1" },
  outputContract: { id: "fixture.move.output", version: "1" },
  execution: {
    type: "base",
    contract: { id: "fixture.move.exec", version: "1" },
  },
  dependencyRefs: [],
  lineage: null,
} satisfies SkillDefinitionInput;

// Independent worked example: the canonical JSON below was serialized from
// the specification (sorted keys, no whitespace, UTF-8) and hashed with
// Python's hashlib, not with this package's implementation.
const baseCanonicalJson =
  '{"canonicalizationVersion":1,"contentSchemaVersion":1,"dependencyRefs":[],"description":"Move to a block.","execution":{"contract":{"id":"fixture.move.exec","version":"1"},"type":"base"},"gameVersionRequirement":{"scheme":"fixture-build","type":"exact","value":"r1"},"inputContract":{"id":"fixture.move.input","version":"1"},"kind":"base","lineage":null,"namespace":"fixture.game","outputContract":{"id":"fixture.move.output","version":"1"},"skillId":"move","version":"1.0.0"}';
const baseExpectedHash =
  "sha256:e2896dfc43548e292a2035dbdc8f9a271f271274e5010838f11bd2f71b0c55b3";

const derivedDefinition = {
  kind: "derived",
  namespace: "fixture.game",
  skillId: "harvest",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "one_of",
    scheme: "fixture-build",
    values: ["r1", "r2"],
  },
  description: "Harvest a visible block.",
  inputContract: { id: "fixture.harvest.input", version: "1" },
  outputContract: { id: "fixture.harvest.output", version: "1" },
  execution: {
    type: "derived",
    artifact: {
      id: "fixture.harvest.ir",
      version: "1",
      content: '{"sequence":[]}',
    },
  },
  dependencyRefs: [scanRef, placeRef],
  lineage: { relation: "derived-from", sources: [scanRef] },
} satisfies SkillDefinitionInput;

const multiSourceDefinition = {
  ...derivedDefinition,
  lineage: { relation: "combined-from", sources: [scanRef, placeRef] },
} satisfies SkillDefinitionInput;

test("canonical JSON is a fixed, independently reproducible projection", () => {
  assert.equal(
    canonicalizeJson(JSON.parse(baseCanonicalJson)),
    baseCanonicalJson,
  );
  assert.equal(computeContentHash(baseDefinition), baseExpectedHash);
});

test("content hash is stable across construction order and omitted null lineage", () => {
  const reordered = {
    lineage: null,
    dependencyRefs: [],
    execution: {
      contract: { version: "1", id: "fixture.move.exec" },
      type: "base",
    },
    outputContract: { version: "1", id: "fixture.move.output" },
    inputContract: { version: "1", id: "fixture.move.input" },
    description: "Move to a block.",
    gameVersionRequirement: {
      value: "r1",
      scheme: "fixture-build",
      type: "exact",
    },
    version: "1.0.0",
    skillId: "move",
    namespace: "fixture.game",
    kind: "base",
  } satisfies SkillDefinitionInput;

  const withoutLineage: SkillDefinitionInput = {
    kind: baseDefinition.kind,
    namespace: baseDefinition.namespace,
    skillId: baseDefinition.skillId,
    version: baseDefinition.version,
    gameVersionRequirement: baseDefinition.gameVersionRequirement,
    description: baseDefinition.description,
    inputContract: baseDefinition.inputContract,
    outputContract: baseDefinition.outputContract,
    execution: baseDefinition.execution,
    dependencyRefs: baseDefinition.dependencyRefs,
  };

  assert.equal(computeContentHash(reordered), baseExpectedHash);
  assert.equal(computeContentHash(withoutLineage), baseExpectedHash);
});

test("semantic changes produce different content hashes", () => {
  const derivedHash = computeContentHash(derivedDefinition);
  const multiSourceHash = computeContentHash(multiSourceDefinition);
  const variants: readonly { id: string; value: SkillDefinitionInput }[] = [
    {
      id: "description whitespace",
      value: {
        ...derivedDefinition,
        description: "Harvest a visible block. ",
      },
    },
    {
      id: "description case",
      value: { ...derivedDefinition, description: "harvest a visible block." },
    },
    {
      id: "dependency order",
      value: {
        ...derivedDefinition,
        dependencyRefs: [placeRef, scanRef],
      },
    },
    {
      id: "lineage relation",
      value: {
        ...derivedDefinition,
        lineage: { relation: "adapted-from", sources: [scanRef] },
      },
    },
    {
      id: "lineage source order",
      value: {
        ...multiSourceDefinition,
        lineage: {
          relation: "combined-from",
          sources: [placeRef, scanRef],
        },
      },
    },
    {
      id: "artifact content",
      value: {
        ...derivedDefinition,
        execution: {
          type: "derived",
          artifact: {
            id: "fixture.harvest.ir",
            version: "1",
            content: '{"sequence":[1]}',
          },
        },
      },
    },
    {
      id: "game version value",
      value: {
        ...derivedDefinition,
        gameVersionRequirement: {
          type: "one_of",
          scheme: "fixture-build",
          values: ["r1", "r3"],
        },
      },
    },
    {
      id: "dependency content hash",
      value: {
        ...derivedDefinition,
        dependencyRefs: [
          { ...scanRef, contentHash: fixtureHash("9") },
          placeRef,
        ],
      },
    },
  ];

  const seen = new Set([derivedHash, multiSourceHash]);
  for (const variant of variants) {
    const value = computeContentHash(variant.value);
    assert.equal(
      /^sha256:[0-9a-f]{64}$/.test(value),
      true,
      `${variant.id}: hash format`,
    );
    assert.equal(seen.has(value), false, `${variant.id}: hash must differ`);
    seen.add(value);
  }
});

test("mutable runtime fields are rejected rather than silently excluded", () => {
  const cases: readonly { id: string; value: unknown }[] = [
    {
      id: "published status",
      value: { ...baseDefinition, published: true },
    },
    {
      id: "created timestamp",
      value: { ...baseDefinition, createdAt: "2026-11-17T00:00:00Z" },
    },
    {
      id: "registry revision",
      value: { ...baseDefinition, registryRevision: 7 },
    },
  ];

  for (const entry of cases) {
    expectInvalidInput(() => computeContentHash(entry.value as SkillDefinitionInput), entry.id);
  }
});

test("definition input validation rejects unsupported shapes", () => {
  const { description: _omitted, ...missingDescription } = baseDefinition;
  const sparseDependencies = [scanRef, , placeRef] as unknown as SkillRef[];
  const dependenciesWithProperty = [scanRef] as SkillRef[] & {
    extra?: number;
  };
  dependenciesWithProperty.extra = 1;
  const dependenciesWithSymbol: SkillRef[] = [scanRef];
  Object.defineProperty(dependenciesWithSymbol, Symbol("hidden"), { value: 1 });

  const cases: readonly { id: string; value: unknown }[] = [
    {
      id: "sparse dependency array",
      value: { ...derivedDefinition, dependencyRefs: sparseDependencies },
    },
    {
      id: "dependency array with property",
      value: { ...derivedDefinition, dependencyRefs: dependenciesWithProperty },
    },
    {
      id: "dependency array with symbol",
      value: { ...derivedDefinition, dependencyRefs: dependenciesWithSymbol },
    },
    { id: "missing required field", value: missingDescription },
    { id: "definition is not plain", value: new Date(0) },
    {
      id: "definition with symbol key",
      value: { ...baseDefinition, [Symbol("hidden")]: 1 },
    },
    {
      id: "dependency list is not an array",
      value: { ...baseDefinition, dependencyRefs: {} },
    },
    {
      id: "one_of with no values",
      value: {
        ...baseDefinition,
        gameVersionRequirement: {
          type: "one_of",
          scheme: "fixture-build",
          values: [],
        },
      },
    },
    {
      id: "derived definition with base execution",
      value: {
        ...derivedDefinition,
        execution: baseDefinition.execution,
      },
    },
    {
      id: "duplicate lineage sources",
      value: {
        ...derivedDefinition,
        lineage: { relation: "derived-from", sources: [scanRef, scanRef] },
      },
    },
    {
      id: "lineage sources is not an array",
      value: {
        ...derivedDefinition,
        lineage: { relation: "derived-from", sources: scanRef },
      },
    },
    { id: "missing description", value: { ...baseDefinition, description: undefined } },
    { id: "unknown kind", value: { ...baseDefinition, kind: "tool" } },
    { id: "empty namespace", value: { ...baseDefinition, namespace: "" } },
    { id: "latest version", value: { ...baseDefinition, version: "latest" } },
    {
      id: "base with lineage",
      value: {
        ...baseDefinition,
        lineage: { relation: "derived-from", sources: [scanRef] },
      },
    },
    {
      id: "derived without lineage",
      value: { ...derivedDefinition, lineage: null },
    },
    {
      id: "kind and execution mismatch",
      value: {
        ...baseDefinition,
        execution: derivedDefinition.execution,
      },
    },
    {
      id: "base kind with derived execution tag",
      value: { ...baseDefinition, execution: { type: "derived" } },
    },
    {
      id: "derived kind with base execution tag",
      value: { ...derivedDefinition, execution: { type: "base" } },
    },
    {
      id: "invalid dependency hash",
      value: {
        ...derivedDefinition,
        dependencyRefs: [{ ...scanRef, contentHash: "sha256:short" }],
      },
    },
    {
      id: "duplicate dependencies",
      value: {
        ...derivedDefinition,
        dependencyRefs: [scanRef, scanRef],
      },
    },
    {
      id: "empty lineage sources",
      value: {
        ...derivedDefinition,
        lineage: { relation: "derived-from", sources: [] },
      },
    },
    {
      id: "unknown lineage relation",
      value: {
        ...derivedDefinition,
        lineage: { relation: "inspired-by", sources: [scanRef] },
      },
    },
    {
      id: "unknown requirement type",
      value: {
        ...baseDefinition,
        gameVersionRequirement: {
          type: "range",
          scheme: "fixture-build",
          min: "r1",
        },
      },
    },
  ];

  for (const entry of cases) {
    expectInvalidInput(() => computeContentHash(entry.value as SkillDefinitionInput), entry.id);
  }
});

test("canonical JSON sorts object keys by code point and preserves arrays", () => {
  assert.equal(
    canonicalizeJson({ b: 1, a: { d: 2, c: 3 } }),
    '{"a":{"c":3,"d":2},"b":1}',
  );
  assert.equal(canonicalizeJson([2, 1, " A "]), '[2,1," A "]');
  assert.equal(canonicalizeJson(null), "null");
  assert.equal(canonicalizeJson(true), "true");
  assert.equal(canonicalizeJson(false), "false");
  assert.equal(
    canonicalizeJson({ ab: 2, a: 3, aa: 1 }),
    '{"a":3,"aa":1,"ab":2}',
  );

  const bmp = "";
  const astral = "\u{10000}";
  assert.equal(
    canonicalizeJson({ [astral]: 1, [bmp]: 2 }),
    `{"${bmp}":2,"${astral}":1}`,
  );
});

test("canonical JSON rejects non-JSON and ambiguous values", () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  const symbolKeyed = { [Symbol("hidden")]: 1 };
  const sparse = [1, , 3];
  const arrayWithProperty: unknown[] & { extra?: number } = [1];
  arrayWithProperty.extra = 2;
  const arrayWithSymbol: unknown[] = [1];
  Object.defineProperty(arrayWithSymbol, Symbol("hidden"), { value: 2 });

  const cases: readonly { id: string; value: unknown }[] = [
    { id: "undefined", value: undefined },
    { id: "function", value: () => 1 },
    { id: "symbol", value: Symbol("x") },
    { id: "bigint", value: 1n },
    { id: "NaN", value: Number.NaN },
    { id: "Infinity", value: Number.POSITIVE_INFINITY },
    { id: "negative zero", value: -0 },
    { id: "Date", value: new Date(0) },
    { id: "Map", value: new Map() },
    { id: "circular", value: circular },
    { id: "symbol key", value: symbolKeyed },
    { id: "sparse array", value: sparse },
    { id: "array property", value: arrayWithProperty },
    { id: "array symbol", value: arrayWithSymbol },
  ];

  for (const entry of cases) {
    expectInvalidInput(() => canonicalizeJson(entry.value), entry.id);
  }
});

test("definition hashes are reusable for recovery and records stay frozen", () => {
  const definition = withContentHash(baseDefinition);
  assert.equal(definition.contentHash, baseExpectedHash);
  assert.equal(contentHashOfDefinition(definition), baseExpectedHash);
  assert.ok(Object.isFrozen(definition));
  assert.ok(Object.isFrozen(definition.gameVersionRequirement));
  assert.ok(Object.isFrozen(definition.dependencyRefs));

  const original = structuredClone(baseDefinition);
  computeContentHash(baseDefinition);
  assert.deepEqual(baseDefinition, original);

  const unsupportedSchema = {
    ...definition,
    contentSchemaVersion: 2,
  } as unknown as SkillDefinition;
  assert.throws(
    () => contentHashOfDefinition(unsupportedSchema),
    (error) =>
      error instanceof RegistryError && error.code === "unsupported_schema",
    "unsupported contentSchemaVersion must fail closed",
  );
});

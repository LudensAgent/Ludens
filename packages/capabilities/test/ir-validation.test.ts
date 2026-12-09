import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import {
  createSkillRegistry,
  RegistryError,
  type ExactSkillView,
  type RegistryContext,
  type SkillDefinitionInput,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import {
  createSkillValidator,
  type SkillExactReader,
  type SkillValidationOutcome,
} from "@ludensagent/capabilities/validation/validator";
import type {
  ContractDefinition,
  ContractResolver,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";

const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "fixture",
  permissions: ["registry.read", "registry.base.register"],
  providerId: "provider-1",
};

const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
  ],
};

const stringSchema: SkillDataSchema = { type: "string" };
const booleanSchema: SkillDataSchema = { type: "boolean" };
const baseInputSchema: SkillDataSchema = {
  type: "object",
  fields: { target: stringSchema },
};
const baseOutputSchema: SkillDataSchema = {
  type: "object",
  fields: { result: stringSchema, done: booleanSchema },
};
const derivedInputSchema: SkillDataSchema = {
  type: "object",
  fields: {
    target: stringSchema,
    flag: booleanSchema,
    targets: { type: "array", items: stringSchema, maxItems: 4 },
  },
};
const derivedOutputSchema: SkillDataSchema = {
  type: "object",
  fields: { result: stringSchema },
};

function contractRef(id: string, version = "1"): {
  readonly id: string;
  readonly version: string;
} {
  return { id, version };
}

function contractMap(): Map<string, ContractDefinition> {
  const map = new Map<string, ContractDefinition>();
  const add = (
    id: string,
    input: SkillDataSchema,
    output: SkillDataSchema,
  ): void => {
    map.set(`${id}@1`, {
      ref: contractRef(id),
      input,
      output,
    });
  };
  add("fixture.move.input", baseInputSchema, baseOutputSchema);
  add("fixture.move.output", baseInputSchema, baseOutputSchema);
  add("fixture.derived.input", derivedInputSchema, derivedOutputSchema);
  add("fixture.derived.output", derivedInputSchema, derivedOutputSchema);
  return map;
}

function resolverFor(map: Map<string, ContractDefinition>): ContractResolver {
  return {
    async resolve(ref) {
      return map.get(`${ref.id}@${ref.version}`) ?? null;
    },
  };
}

interface Fixture {
  readonly registry: SkillRegistry;
  readonly reader: SkillExactReader;
  readonly contractResolver: ContractResolver;
  readonly baseRef: SkillRef;
  readonly secondBaseRef: SkillRef;
  readonly derivedCounter: { value: number };
}

function refOf(definition: SkillDefinitionInput): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

function baseDefinition(skillId = "move"): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: "fixture.game",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: "Move to a nearby block.",
    inputContract: contractRef("fixture.move.input"),
    outputContract: contractRef("fixture.move.output"),
    execution: {
      type: "base",
      contract: contractRef("fixture.move.exec"),
    },
    dependencyRefs: [],
    lineage: null,
  };
}

function derivedDefinition(
  skillId: string,
  ir: unknown,
  dependencyRefs: readonly SkillRef[],
  lineageSources: readonly SkillRef[] = dependencyRefs,
): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: `Derived ${skillId}.`,
    inputContract: contractRef("fixture.derived.input"),
    outputContract: contractRef("fixture.derived.output"),
    execution: {
      type: "derived",
      artifact: {
        id: `fixture.${skillId}.ir`,
        version: "1",
        content: JSON.stringify(ir),
      },
    },
    dependencyRefs,
    lineage: { relation: "derived-from", sources: lineageSources },
  };
}

async function createFixture(): Promise<Fixture> {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
  });
  await registry.open();
  const base = baseDefinition();
  const baseRef = refOf(base);
  await registry.registerBase(
    {
      definition: base,
      providerRegistrationRevision: "1",
      contract: contractRef("fixture.move.exec"),
      implementation: {
        implementationId: "fixture.move.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.move",
      },
      mutationId: "m-base-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  const secondBase = baseDefinition("scan");
  const secondBaseRef = refOf(secondBase);
  await registry.registerBase(
    {
      definition: secondBase,
      providerRegistrationRevision: "1",
      contract: contractRef("fixture.move.exec"),
      implementation: {
        implementationId: "fixture.scan.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.scan",
      },
      mutationId: "m-second-base-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  const contracts = contractMap();
  return {
    registry,
    reader: {
      getExact: (ref) => registry.getExact(ref, agentContext),
    },
    contractResolver: resolverFor(contracts),
    baseRef,
    secondBaseRef,
    derivedCounter: { value: 0 },
  };
}

async function createDerived(
  fixture: Fixture,
  ir: unknown,
  dependencyRefs: readonly SkillRef[] = [fixture.baseRef],
  lineageSources: readonly SkillRef[] = dependencyRefs,
): Promise<SkillRef> {
  fixture.derivedCounter.value += 1;
  const skillId = `derived-${fixture.derivedCounter.value}`;
  const definition = derivedDefinition(
    skillId,
    ir,
    dependencyRefs,
    lineageSources,
  );
  const ref = refOf(definition);
  await fixture.registry.createCandidate(
    {
      definition,
      changeSummary: "fixture candidate",
      mutationId: `m-${skillId}`,
      expectedRevision: 0,
    },
    agentContext,
  );
  return ref;
}

function inputRef(path: readonly string[]): unknown {
  return { type: "ref", source: "input", path };
}

function itemRef(path: readonly string[]): unknown {
  return { type: "ref", source: "item", path };
}

function callRef(callId: string, path: readonly string[]): unknown {
  return { type: "ref", source: "call", callId, path };
}

function call(
  callId: string,
  target: SkillRef,
  inputs: Record<string, unknown>,
): unknown {
  return { type: "call", callId, target, inputs };
}

function validIr(baseRef: SkillRef): unknown {
  return {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [
        call("move1", baseRef, { target: inputRef(["target"]) }),
        {
          type: "if",
          condition: {
            op: "and",
            values: [
              {
                op: "compare",
                cmp: "eq",
                left: inputRef(["flag"]),
                right: { type: "literal", value: true },
              },
              { op: "not", value: { op: "exists", value: inputRef(["target"]) } },
            ],
          },
          then: call("move2", baseRef, { target: inputRef(["target"]) }),
          else: call("move3", baseRef, { target: inputRef(["target"]) }),
          unknown: call("move4", baseRef, { target: inputRef(["target"]) }),
        },
        {
          type: "foreach",
          over: inputRef(["targets"]),
          itemAs: "target",
          maxItems: 3,
          body: call("move5", baseRef, { target: itemRef([]) }),
        },
        {
          type: "repeat",
          maxIterations: 2,
          body: call("move6", baseRef, { target: inputRef(["target"]) }),
          until: {
            op: "or",
            values: [
              { op: "exists", value: callRef("move6", ["done"]) },
              { op: "exists", value: callRef("move6", ["result"]) },
            ],
          },
        },
      ],
    },
    outputs: { result: callRef("move1", ["result"]) },
  };
}

function irWithOutputs(baseRef: SkillRef, outputs: unknown): unknown {
  const ir = validIr(baseRef) as {
    format: string;
    schemaVersion: number;
    root: unknown;
    outputs: unknown;
  };
  return { ...ir, outputs };
}

async function validate(
  fixture: Fixture,
  ref: SkillRef,
): Promise<SkillValidationOutcome> {
  return createSkillValidator({
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
  }).validate(ref);
}

function expectDiagnostic(
  outcome: SkillValidationOutcome,
  code: string,
  label: string,
): void {
  assert.notEqual(outcome.status, "valid", `${label}: unexpectedly valid`);
  assert.equal(outcome.diagnostics[0]?.code, code, `${label}: code`);
  assert.ok((outcome.diagnostics[0]?.path.length ?? 0) > 0, `${label}: path`);
}

test("parser accepts the frozen schema-1 node set", () => {
  const baseRef: SkillRef = {
    namespace: "fixture.game",
    skillId: "move",
    version: "1.0.0",
    contentHash: `sha256:${"0".repeat(64)}`,
  };
  const result = parseSkillIr(JSON.stringify(validIr(baseRef)));
  assert.equal(result.ok, true);
  if (!result.ok) {
    assert.fail("valid IR was rejected");
  }
  assert.equal(result.callSites, 6);
  assert.equal(result.nodeCount, 10);
  assert.ok(result.maxDepth >= 2);
  assert.equal(result.document.root.type, "sequence");
  assert.equal(result.document.outputs.result?.type, "ref");
});

test("parser rejects invalid formats, nodes, fields, and bounds", () => {
  const baseRef: SkillRef = {
    namespace: "fixture.game",
    skillId: "move",
    version: "1.0.0",
    contentHash: `sha256:${"0".repeat(64)}`,
  };
  const valid = validIr(baseRef) as Record<string, unknown>;
  const cases: Array<[string, string, unknown, string]> = [
    ["non-JSON body", "invalid_ir", "not json", "artifact.content"],
    [
      "wrong format",
      "unsupported_ir_format",
      { ...valid, format: "other" },
      "ir.format",
    ],
    [
      "wrong schema version",
      "unsupported_ir_format",
      { ...valid, schemaVersion: 2 },
      "ir.schemaVersion",
    ],
    [
      "unknown document field",
      "invalid_ir",
      { ...valid, extra: true },
      "ir.extra",
    ],
    [
      "empty sequence",
      "invalid_ir",
      {
        ...valid,
        root: { type: "sequence", steps: [] },
        outputs: {},
      },
      "ir.root.steps",
    ],
    [
      "unsupported node",
      "unsupported_ir_node",
      {
        ...valid,
        root: { type: "parallel", steps: [] },
        outputs: {},
      },
      "ir.root.type",
    ],
    [
      "duplicate call id",
      "invalid_ir",
      {
        ...valid,
        root: {
          type: "sequence",
          steps: [
            call("same", baseRef, { target: inputRef(["target"]) }),
            call("same", baseRef, { target: inputRef(["target"]) }),
          ],
        },
        outputs: {},
      },
      "ir.root.steps[1].callId",
    ],
    [
      "latest target",
      "invalid_ir",
      {
        ...valid,
        root: call("c", { ...baseRef, version: "latest" }, {}),
        outputs: {},
      },
      "ir.root.target",
    ],
    [
      "empty foreach bound",
      "invalid_ir",
      {
        ...valid,
        root: {
          type: "foreach",
          over: inputRef(["targets"]),
          itemAs: "target",
          maxItems: 0,
          body: call("c", baseRef, { target: itemRef([]) }),
        },
        outputs: {},
      },
      "ir.root.maxItems",
    ],
    [
      "oversized repeat bound",
      "invalid_ir",
      {
        ...valid,
        root: {
          type: "repeat",
          maxIterations: 101,
          body: call("c", baseRef, { target: inputRef(["target"]) }),
        },
        outputs: {},
      },
      "ir.root.maxIterations",
    ],
    [
      "literal array is empty",
      "invalid_ir",
      {
        ...valid,
        root: call("c", baseRef, {
          target: { type: "array", items: [] },
        }),
        outputs: {},
      },
      "ir.root.inputs.target.items",
    ],
    [
      "unknown expression",
      "invalid_ir",
      {
        ...valid,
        root: call("c", baseRef, {
          target: { type: "template", value: "x" },
        }),
        outputs: {},
      },
      "ir.root.inputs.target.type",
    ],
    [
      "exists with literal",
      "invalid_ir",
      {
        ...valid,
        root: {
          type: "if",
          condition: {
            op: "exists",
            value: { type: "literal", value: true },
          },
          then: call("c", baseRef, { target: inputRef(["target"]) }),
        },
        outputs: {},
      },
      "ir.root.condition.value",
    ],
    [
      "single and operand",
      "invalid_ir",
      {
        ...valid,
        root: {
          type: "if",
          condition: {
            op: "and",
            values: [{ op: "exists", value: inputRef(["flag"]) }],
          },
          then: call("c", baseRef, { target: inputRef(["target"]) }),
        },
        outputs: {},
      },
      "ir.root.condition.values",
    ],
    [
      "unknown condition op",
      "invalid_ir",
      {
        ...valid,
        root: {
          type: "if",
          condition: { op: "matches" },
          then: call("c", baseRef, { target: inputRef(["target"]) }),
        },
        outputs: {},
      },
      "ir.root.condition.op",
    ],
  ];

  for (const [label, code, value, path] of cases) {
    const result = parseSkillIr(
      typeof value === "string" ? value : JSON.stringify(value),
    );
    assert.equal(result.ok, false, label);
    if (!result.ok) {
      assert.equal(result.diagnostics[0]?.code, code, `${label}: code`);
      assert.equal(result.diagnostics[0]?.path, path, `${label}: path`);
    }
  }

  const tooDeep = parseSkillIr(
    JSON.stringify({
      ...valid,
      root: {
        type: "sequence",
        steps: [
          {
            type: "sequence",
            steps: [
              {
                type: "sequence",
                steps: [
                  call("deep", baseRef, { target: inputRef(["target"]) }),
                ],
              },
            ],
          },
        ],
      },
      outputs: {},
    }),
    { maxDepth: 1 },
  );
  assert.equal(tooDeep.ok, false);
  if (!tooDeep.ok) {
    assert.equal(tooDeep.diagnostics[0]?.code, "resolver_limit_exceeded");
  }

  const oversized = parseSkillIr(JSON.stringify(valid), { maxBytes: 10 });
  assert.equal(oversized.ok, false);
  if (!oversized.ok) {
    assert.equal(oversized.diagnostics[0]?.code, "resolver_limit_exceeded");
  }

  const badLimits = parseSkillIr(JSON.stringify(valid), {
    maxNodes: 0,
  });
  assert.equal(badLimits.ok, false);
  if (!badLimits.ok) {
    assert.equal(badLimits.diagnostics[0]?.code, "invalid_input");
  }
});

test("parser rejects additional malformed shapes and bounds", () => {
  const baseRef: SkillRef = {
    namespace: "fixture.game",
    skillId: "move",
    version: "1.0.0",
    contentHash: `sha256:${"0".repeat(64)}`,
  };
  const doc = (root: unknown, outputs: unknown = {}): unknown => ({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root,
    outputs,
  });
  const simpleCall = (overrides: Record<string, unknown>) =>
    doc({
      type: "call",
      callId: "c",
      target: baseRef,
      inputs: {},
      ...overrides,
    });
  const fields = (count: number): Record<string, unknown> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `f${index}`,
        { type: "literal", value: index },
      ]),
    );
  const outputs = (count: number): Record<string, unknown> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `o${index}`,
        { type: "literal", value: index },
      ]),
    );
  const rawInfinite = `{"format":"ludens.skill-ir","schemaVersion":1,"root":{"type":"sequence","steps":[{"type":"call","callId":"c","target":${JSON.stringify(baseRef)},"inputs":{"x":{"type":"literal","value":1e999}}}]},"outputs":{}}`;

  const cases: Array<[string, unknown, string, unknown?]> = [
    ["document not object", [], "invalid_ir"],
    ["outputs not object", doc({ type: "call", callId: "c", target: baseRef, inputs: {} }, []), "invalid_ir"],
    ["empty call id", simpleCall({ callId: "" }), "invalid_ir"],
    ["long call id", simpleCall({ callId: "x".repeat(201) }), "invalid_ir"],
    ["control char call id", simpleCall({ callId: "a\u0001" }), "invalid_ir"],
    [
      "empty path segment",
      simpleCall({ inputs: { x: { type: "ref", source: "input", path: [""] } } }),
      "invalid_ir",
    ],
    [
      "path too deep",
      simpleCall({
        inputs: {
          x: {
            type: "ref",
            source: "input",
            path: Array.from({ length: 17 }, () => "a"),
          },
        },
      }),
      "invalid_ir",
    ],
    [
      "literal object",
      simpleCall({ inputs: { x: { type: "literal", value: {} } } }),
      "invalid_ir",
    ],
    [
      "unknown ref source",
      simpleCall({ inputs: { x: { type: "ref", source: "local", path: [] } } }),
      "invalid_ir",
    ],
    [
      "too many object fields",
      simpleCall({ inputs: { x: { type: "object", fields: fields(65) } } }),
      "resolver_limit_exceeded",
    ],
    [
      "too many array items",
      simpleCall({
        inputs: {
          x: {
            type: "array",
            items: Array.from({ length: 65 }, () => ({ type: "literal", value: 1 })),
          },
        },
      }),
      "resolver_limit_exceeded",
    ],
    [
      "invalid comparison",
      doc({
        type: "if",
        condition: {
          op: "compare",
          cmp: "like",
          left: inputRef(["a"]),
          right: { type: "literal", value: 1 },
        },
        then: { type: "call", callId: "c", target: baseRef, inputs: {} },
      }),
      "invalid_ir",
    ],
    ["missing target", doc({ type: "call", callId: "c", inputs: {} }), "invalid_ir"],
    [
      "too many call inputs",
      simpleCall({ inputs: fields(65) }),
      "resolver_limit_exceeded",
    ],
    [
      "foreach over literal",
      doc({
        type: "foreach",
        over: { type: "literal", value: "x" },
        itemAs: "item",
        maxItems: 1,
        body: { type: "call", callId: "c", target: baseRef, inputs: {} },
      }),
      "invalid_ir",
    ],
    [
      "if without then",
      doc({
        type: "if",
        condition: { op: "exists", value: inputRef(["a"]) },
      }),
      "invalid_ir",
    ],
    ["node type not string", doc({ type: 1 }), "invalid_ir"],
    [
      "sequence steps not array",
      doc({ type: "sequence", steps: {} }),
      "invalid_ir",
    ],
    ["too many outputs", doc({ type: "call", callId: "c", target: baseRef, inputs: {} }, outputs(65)), "resolver_limit_exceeded"],
    ["node limit", JSON.stringify(doc({ type: "sequence", steps: [
      { type: "call", callId: "a", target: baseRef, inputs: {} },
      { type: "call", callId: "b", target: baseRef, inputs: {} },
    ] })), "resolver_limit_exceeded", { maxNodes: 1 }],
    ["call site limit", JSON.stringify(doc({ type: "sequence", steps: [
      { type: "call", callId: "a", target: baseRef, inputs: {} },
      { type: "call", callId: "b", target: baseRef, inputs: {} },
    ] })), "resolver_limit_exceeded", { maxCallSites: 1 }],
    ["value depth limit", JSON.stringify(simpleCall({ inputs: {
      x: {
        type: "object",
        fields: { y: { type: "ref", source: "input", path: [] } },
      },
    } })), "resolver_limit_exceeded", { maxValueDepth: 1 }],
    ["limits not object", JSON.stringify(simpleCall({})), "invalid_input", 1],
    ["unknown limit key", JSON.stringify(simpleCall({})), "invalid_input", { maxNodez: 1 }],
  ];

  // `simpleCall` overrides inputs when provided; build a valid call for the
  // limit cases where inputs were not overridden.
  cases.push([
    "raw infinite literal",
    rawInfinite,
    "invalid_ir",
  ]);
  cases.push([
    "non-string content",
    1 as never,
    "invalid_input",
  ]);

  for (const [label, value, code, limits] of cases) {
    const content =
      typeof value === "string"
        ? value
        : label === "non-string content"
          ? (value as never)
          : JSON.stringify(value);
    const result = parseSkillIr(
      content as string,
      limits as never,
    );
    assert.equal(result.ok, false, label);
    if (!result.ok) {
      assert.equal(result.diagnostics[0]?.code, code, `${label}: code`);
    }
  }

  const dangerous = `{"format":"ludens.skill-ir","schemaVersion":1,"root":{"type":"call","callId":"c","target":${JSON.stringify(baseRef)},"inputs":{"__proto__":{"type":"literal","value":1}}},"outputs":{}}`;
  const dangerousResult = parseSkillIr(dangerous);
  assert.equal(dangerousResult.ok, false);
  if (!dangerousResult.ok) {
    assert.equal(dangerousResult.diagnostics[0]?.code, "invalid_ir");
  }

  const dangerousIdentifier = parseSkillIr(
    JSON.stringify(
      doc({
        type: "call",
        callId: "__proto__",
        target: baseRef,
        inputs: {},
      }),
    ),
  );
  assert.equal(dangerousIdentifier.ok, false);
  if (!dangerousIdentifier.ok) {
    assert.equal(dangerousIdentifier.diagnostics[0]?.code, "invalid_ir");
  }

  const objectAndArray = parseSkillIr(
    JSON.stringify(
      doc({
        type: "call",
        callId: "c",
        target: baseRef,
        inputs: {
          obj: { type: "object", fields: { a: { type: "literal", value: 1 } } },
          arr: { type: "array", items: [{ type: "literal", value: 1 }] },
        },
      }),
    ),
  );
  assert.equal(objectAndArray.ok, true);

  const deepCondition = parseSkillIr(
    JSON.stringify(
      doc({
        type: "if",
        condition: { op: "not", value: { op: "exists", value: inputRef(["a"]) } },
        then: { type: "call", callId: "c", target: baseRef, inputs: {} },
      }),
    ),
    { maxValueDepth: 1 },
  );
  assert.equal(deepCondition.ok, false);
  if (!deepCondition.ok) {
    assert.equal(deepCondition.diagnostics[0]?.code, "resolver_limit_exceeded");
  }

  const wideCondition = parseSkillIr(
    JSON.stringify(
      doc({
        type: "if",
        condition: {
          op: "and",
          values: [
            { op: "exists", value: inputRef(["a"]) },
            { op: "exists", value: inputRef(["b"]) },
          ],
        },
        then: { type: "call", callId: "c", target: baseRef, inputs: {} },
      }),
    ),
    { maxNodes: 1 },
  );
  assert.equal(wideCondition.ok, false);
  if (!wideCondition.ok) {
    assert.equal(wideCondition.diagnostics[0]?.code, "resolver_limit_exceeded");
  }
});

test("validator accepts a base Skill and a fully typed derived sequence", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());

  const baseOutcome = await validate(fixture, fixture.baseRef);
  assert.equal(baseOutcome.status, "valid");
  if (baseOutcome.status === "valid") {
    assert.equal(baseOutcome.analysis.ir, null);
    assert.deepEqual(baseOutcome.dependencyRefs, []);
  }

  const derivedRef = await createDerived(fixture, validIr(fixture.baseRef));
  const derivedOutcome = await validate(fixture, derivedRef);
  assert.equal(derivedOutcome.status, "valid");
  if (derivedOutcome.status === "valid") {
    assert.equal(derivedOutcome.dependencyRefs.length, 1);
    assert.equal(derivedOutcome.analysis.callSites, 6);
    assert.ok(derivedOutcome.analysis.ir !== null);
  }
});

test("validator accepts if without else/unknown and repeat without until", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const ir = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [
        {
          type: "if",
          condition: { op: "exists", value: inputRef(["flag"]) },
          then: call("branch", fixture.baseRef, {
            target: inputRef(["target"]),
          }),
        },
        {
          type: "repeat",
          maxIterations: 2,
          body: call("loop", fixture.baseRef, {
            target: inputRef(["target"]),
          }),
        },
      ],
    },
    outputs: { result: inputRef(["target"]) },
  };
  const ref = await createDerived(fixture, ir);
  assert.equal((await validate(fixture, ref)).status, "valid");
});

test("validator rejects contract and data-flow violations", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());

  const cases: Array<[string, unknown, string]> = [
    [
      "branch-local output after if",
      irWithOutputs(fixture.baseRef, {
        result: callRef("move2", ["result"]),
      }),
      "dataflow_invalid",
    ],
    [
      "loop-body output outside loop",
      irWithOutputs(fixture.baseRef, {
        result: callRef("move6", ["result"]),
      }),
      "dataflow_invalid",
    ],
    [
      "item outside foreach",
      irWithOutputs(fixture.baseRef, { result: itemRef([]) }),
      "dataflow_invalid",
    ],
    [
      "missing input path",
      irWithOutputs(fixture.baseRef, {
        result: inputRef(["missing"]),
      }),
      "dataflow_invalid",
    ],
    [
      "missing call output path",
      irWithOutputs(fixture.baseRef, {
        result: callRef("move1", ["missing"]),
      }),
      "dataflow_invalid",
    ],
    [
      "root output type mismatch",
      irWithOutputs(fixture.baseRef, {
        result: { type: "literal", value: true },
      }),
      "contract_mismatch",
    ],
    [
      "missing root output",
      irWithOutputs(fixture.baseRef, {}),
      "contract_mismatch",
    ],
    [
      "extra root output",
      irWithOutputs(fixture.baseRef, {
        result: callRef("move1", ["result"]),
        extra: { type: "literal", value: 1 },
      }),
      "contract_mismatch",
    ],
  ];

  for (const [label, ir, code] of cases) {
    const ref = await createDerived(fixture, ir);
    const outcome = await validate(fixture, ref);
    expectDiagnostic(outcome, code, label);
  }
});

test("validator rejects dependency, condition, and target violations", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());

  const mismatchedRef = await createDerived(
    fixture,
    validIr(fixture.baseRef),
    [],
    [fixture.baseRef],
  );
  expectDiagnostic(
    await validate(fixture, mismatchedRef),
    "dependency_mismatch",
    "missing declared dependency",
  );

  const extraDependencyRef = await createDerived(
    fixture,
    validIr(fixture.baseRef),
    [fixture.baseRef, fixture.secondBaseRef],
    [fixture.baseRef],
  );
  expectDiagnostic(
    await validate(fixture, extraDependencyRef),
    "dependency_mismatch",
    "extra declared dependency",
  );

  const missingRef = await createDerived(
    fixture,
    {
      format: "ludens.skill-ir",
      schemaVersion: 1,
      root: call("move", fixture.secondBaseRef, {
        target: inputRef(["target"]),
      }),
      outputs: {},
    },
    [fixture.secondBaseRef],
  );
  const missingRootView = await fixture.registry.getExact(
    missingRef,
    agentContext,
  );
  const missingReader: SkillExactReader = {
    async getExact(ref) {
      if (
        ref.namespace === missingRef.namespace &&
        ref.skillId === missingRef.skillId &&
        ref.version === missingRef.version &&
        ref.contentHash === missingRef.contentHash
      ) {
        return missingRootView;
      }
      throw new RegistryError("not_found", "target missing");
    },
  };
  expectDiagnostic(
    await createSkillValidator({
      reader: missingReader,
      contractResolver: fixture.contractResolver,
    }).validate(missingRef),
    "skill_not_found",
    "missing target",
  );

  const badConditionRef = await createDerived(fixture, {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "if",
      condition: {
        op: "compare",
        cmp: "lt",
        left: inputRef(["target"]),
        right: { type: "literal", value: 1 },
      },
      then: call("move", fixture.baseRef, {
        target: inputRef(["target"]),
      }),
    },
    outputs: {},
  });
  expectDiagnostic(
    await validate(fixture, badConditionRef),
    "dataflow_invalid",
    "ordering comparison on strings",
  );

  const badForeachRef = await createDerived(fixture, {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "foreach",
      over: inputRef(["target"]),
      itemAs: "target",
      maxItems: 2,
      body: call("move", fixture.baseRef, {
        target: itemRef([]),
      }),
    },
    outputs: {},
  });
  expectDiagnostic(
    await validate(fixture, badForeachRef),
    "dataflow_invalid",
    "foreach over a non-array",
  );

  const futureCallRef = await createDerived(fixture, {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [
        call("first", fixture.baseRef, {
          target: callRef("second", ["result"]),
        }),
        call("second", fixture.baseRef, {
          target: inputRef(["target"]),
        }),
      ],
    },
    outputs: {},
  });
  expectDiagnostic(
    await validate(fixture, futureCallRef),
    "dataflow_invalid",
    "future call output",
  );

});

test("validator maps read, contract, and option failures", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const validator = createSkillValidator({
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
  });

  const invalidRef = await validator.validate({
    namespace: "fixture.game",
    skillId: "move",
    version: "latest",
    contentHash: fixture.baseRef.contentHash,
  } as SkillRef);
  expectDiagnostic(invalidRef, "invalid_skill_ref", "invalid ref");
  assert.equal(invalidRef.root, null);

  const notFound = await validator.validate({
    ...fixture.baseRef,
    contentHash: `sha256:${"b".repeat(64)}`,
  });
  expectDiagnostic(notFound, "skill_not_found", "not found");
  assert.equal(notFound.status, "invalid");

  const noContract = createSkillValidator({
    reader: fixture.reader,
    contractResolver: { async resolve() { return null; } },
  });
  expectDiagnostic(
    await noContract.validate(fixture.baseRef),
    "contract_not_found",
    "missing contract",
  );

  const throwingContract = createSkillValidator({
    reader: fixture.reader,
    contractResolver: {
      async resolve() {
        throw new Error("contract backend down");
      },
    },
  });
  expectDiagnostic(
    await throwingContract.validate(fixture.baseRef),
    "validation_unavailable",
    "contract resolver failure",
  );

  const malformedContract = createSkillValidator({
    reader: fixture.reader,
    contractResolver: {
      async resolve() {
        return {
          ref: contractRef("fixture.move.input"),
          input: 1,
          output: 2,
        } as never;
      },
    },
  });
  expectDiagnostic(
    await malformedContract.validate(fixture.baseRef),
    "validation_unavailable",
    "malformed contract",
  );

  const readFailure: SkillExactReader = {
    async getExact() {
      throw new Error("storage down");
    },
  };
  expectDiagnostic(
    await createSkillValidator({
      reader: readFailure,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "validation_unavailable",
    "reader failure",
  );

  const storageFailure: SkillExactReader = {
    async getExact() {
      throw new RegistryError("storage_io_error", "storage down");
    },
  };
  expectDiagnostic(
    await createSkillValidator({
      reader: storageFailure,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "validation_unavailable",
    "registry storage failure",
  );

  const stringReader: SkillExactReader = {
    async getExact() {
      throw "reader boom";
    },
  };
  expectDiagnostic(
    await createSkillValidator({
      reader: stringReader,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "validation_unavailable",
    "non-error reader failure",
  );

  const stringResolver = createSkillValidator({
    reader: fixture.reader,
    contractResolver: {
      async resolve() {
        throw "contract boom";
      },
    },
  });
  expectDiagnostic(
    await stringResolver.validate(fixture.baseRef),
    "validation_unavailable",
    "non-error contract failure",
  );

  assert.throws(
    () =>
      createSkillValidator({
        reader: null as never,
        contractResolver: fixture.contractResolver,
      }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "options.reader",
  );
  assert.throws(
    () =>
      createSkillValidator({
        reader: fixture.reader,
        contractResolver: null as never,
      }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "options.contractResolver",
  );
  assert.throws(
    () =>
      createSkillValidator({
        reader: fixture.reader,
        contractResolver: fixture.contractResolver,
        limits: [] as never,
      }),
    (error: unknown) =>
      error instanceof SkillValidationFailure && error.path === "limits",
  );
  assert.throws(
    () =>
      createSkillValidator({
        reader: fixture.reader,
        contractResolver: fixture.contractResolver,
        limits: { maxNodez: 1 } as never,
      }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "limits.maxNodez",
  );
  assert.throws(
    () =>
      createSkillValidator({
        reader: fixture.reader,
        contractResolver: fixture.contractResolver,
        limits: { maxNodes: 0 },
      }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "limits.maxNodes",
  );

  assert.throws(
    () => createSkillValidator({ reader: {} as never, contractResolver: fixture.contractResolver }),
    /getExact/,
  );
  assert.throws(
    () =>
      createSkillValidator({
        reader: fixture.reader,
        contractResolver: {} as never,
      }),
    /resolve/,
  );
  assert.throws(
    () =>
      createSkillValidator({
        reader: fixture.reader,
        contractResolver: fixture.contractResolver,
        limits: { maxDiagnostics: 0 },
      }),
    /positive integer/,
  );
});

test("validator rejects execution, target, permission, and limit inconsistencies", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const baseView = await fixture.registry.getExact(
    fixture.baseRef,
    agentContext,
  );
  const derivedRef = await createDerived(fixture, validIr(fixture.baseRef));
  const derivedView = await fixture.registry.getExact(
    derivedRef,
    agentContext,
  );

  const fake = (view: ExactSkillView): SkillExactReader => ({
    async getExact() {
      return view;
    },
  });

  const baseExecutionMismatch = fake({
    ...baseView,
    definition: {
      ...baseView.definition,
      kind: "base",
      execution: {
        type: "derived",
        artifact: { id: "x", version: "1", content: "{}" },
      },
    } as never,
  });
  expectDiagnostic(
    await createSkillValidator({
      reader: baseExecutionMismatch,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "invalid_ir",
    "base execution mismatch",
  );

  const registrationIdentity = fake({
    ...baseView,
    baseRegistration:
      baseView.baseRegistration === null
        ? null
        : {
            ...baseView.baseRegistration,
            ref: { ...fixture.baseRef, skillId: "other" },
          },
  });
  expectDiagnostic(
    await createSkillValidator({
      reader: registrationIdentity,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "content_identity_mismatch",
    "registration identity mismatch",
  );

  const derivedExecutionMismatch = fake({
    ...derivedView,
    definition: {
      ...derivedView.definition,
      kind: "derived",
      execution: {
        type: "base",
        contract: contractRef("fixture.move.exec"),
      },
    } as never,
  });
  expectDiagnostic(
    await createSkillValidator({
      reader: derivedExecutionMismatch,
      contractResolver: fixture.contractResolver,
    }).validate(derivedRef),
    "invalid_ir",
    "derived execution mismatch",
  );

  const badContentDefinition = derivedDefinition("bad-json", {}, [
    fixture.baseRef,
  ]);
  (
    badContentDefinition.execution as {
      artifact: { content: string };
    }
  ).artifact.content = "not json";
  const badContentRef = refOf(badContentDefinition);
  await fixture.registry.createCandidate(
    {
      definition: badContentDefinition,
      changeSummary: "invalid artifact",
      mutationId: "m-bad-json",
      expectedRevision: 0,
    },
    agentContext,
  );
  expectDiagnostic(
    await validate(fixture, badContentRef),
    "invalid_ir",
    "unparseable artifact",
  );

  const targetIdentityMismatch: SkillExactReader = {
    async getExact(ref) {
      if (
        ref.namespace === derivedRef.namespace &&
        ref.skillId === derivedRef.skillId &&
        ref.version === derivedRef.version &&
        ref.contentHash === derivedRef.contentHash
      ) {
        return derivedView;
      }
      return {
        ...baseView,
        definition: {
          ...baseView.definition,
          contentHash: `sha256:${"d".repeat(64)}`,
        } as never,
      };
    },
  };
  expectDiagnostic(
    await createSkillValidator({
      reader: targetIdentityMismatch,
      contractResolver: fixture.contractResolver,
    }).validate(derivedRef),
    "content_identity_mismatch",
    "target identity mismatch",
  );

  const partialContracts = contractMap();
  const missingTargetContract = createSkillValidator({
    reader: fixture.reader,
    contractResolver: {
      async resolve(ref) {
        if (ref.id.startsWith("fixture.move.")) {
          return null;
        }
        return partialContracts.get(`${ref.id}@${ref.version}`) ?? null;
      },
    },
  });
  expectDiagnostic(
    await missingTargetContract.validate(derivedRef),
    "contract_not_found",
    "missing target contract",
  );

  const permissionReader: SkillExactReader = {
    async getExact() {
      throw new RegistryError("permission_denied", "denied");
    },
  };
  const permissionOutcome = await createSkillValidator({
    reader: permissionReader,
    contractResolver: fixture.contractResolver,
  }).validate(fixture.baseRef);
  assert.equal(permissionOutcome.status, "unavailable");
  expectDiagnostic(permissionOutcome, "permission_denied", "permission denied");

  const undefinedReader: SkillExactReader = {
    async getExact() {
      return undefined as never;
    },
  };
  expectDiagnostic(
    await createSkillValidator({
      reader: undefinedReader,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "validation_unavailable",
    "reader returned no view",
  );

  assert.throws(
    () => createSkillValidator(null as never),
    (error: unknown) =>
      error instanceof SkillValidationFailure && error.path === "options",
  );
  assert.throws(
    () =>
      createSkillValidator({
        reader: fixture.reader,
        contractResolver: fixture.contractResolver,
        limits: 1 as never,
      }),
    (error: unknown) =>
      error instanceof SkillValidationFailure && error.path === "limits",
  );
  const limited = await createSkillValidator({
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
    limits: { maxNodes: 100, maxDiagnostics: 4 },
  }).validate(fixture.baseRef);
  assert.equal(limited.status, "valid");
});

test("validator rejects inconsistent base registration facts", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const baseView = await fixture.registry.getExact(
    fixture.baseRef,
    agentContext,
  );
  const fakeView = (
    overrides: Partial<ExactSkillView>,
  ): SkillExactReader => ({
    async getExact() {
      return { ...baseView, ...overrides };
    },
  });

  const noRegistration = fakeView({ baseRegistration: null });
  const noRegistrationOutcome = await createSkillValidator({
    reader: noRegistration,
    contractResolver: fixture.contractResolver,
  }).validate(fixture.baseRef);
  expectDiagnostic(
    noRegistrationOutcome,
    "binding_unknown",
    "missing registration",
  );
  assert.equal(noRegistrationOutcome.status, "unknown");

  const inactive = fakeView({
    baseRegistration:
      baseView.baseRegistration === null
        ? null
        : { ...baseView.baseRegistration, status: "disabled" },
  });
  const inactiveOutcome = await createSkillValidator({
    reader: inactive,
    contractResolver: fixture.contractResolver,
  }).validate(fixture.baseRef);
  expectDiagnostic(inactiveOutcome, "binding_unknown", "inactive registration");
  assert.equal(inactiveOutcome.status, "unknown");

  const wrongContract = fakeView({
    baseRegistration:
      baseView.baseRegistration === null
        ? null
        : {
            ...baseView.baseRegistration,
            contract: contractRef("fixture.other.exec"),
          },
  });
  expectDiagnostic(
    await createSkillValidator({
      reader: wrongContract,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "contract_mismatch",
    "registration contract mismatch",
  );

  const wrongIdentity = fakeView({
    definition: {
      ...baseView.definition,
      contentHash: `sha256:${"c".repeat(64)}`,
    } as ExactSkillView["definition"],
  });
  expectDiagnostic(
    await createSkillValidator({
      reader: wrongIdentity,
      contractResolver: fixture.contractResolver,
    }).validate(fixture.baseRef),
    "content_identity_mismatch",
    "identity mismatch",
  );
});

test("validator enforces inline inputSchema on nested derived call targets and fails closed on corrupt target IR", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const childDoc = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    inputSchema: {
      type: "object",
      fields: {
        label: { type: "string" },
      },
      additional: false,
    },
    root: call("c1", fixture.baseRef, { target: inputRef(["label"]) }),
    outputs: { result: { type: "ref", source: "call", callId: "c1", path: ["result"] } },
  };
  const childDef: SkillDefinitionInput = {
    kind: "derived",
    namespace: "fixture.game",
    skillId: "child-inline",
    version: "1.0.0",
    gameVersionRequirement: { type: "exact", scheme: "fixture-build", value: "r1" },
    description: "Child derived skill with inline inputSchema.",
    inputContract: contractRef("fixture.derived.input"),
    outputContract: contractRef("fixture.derived.output"),
    execution: {
      type: "derived",
      artifact: {
        id: "child-inline-ir",
        version: "1",
        content: JSON.stringify(childDoc),
      },
    },
    dependencyRefs: [fixture.baseRef],
    lineage: { relation: "derived-from", sources: [fixture.baseRef] },
  };
  const childRef = refOf(childDef);
  await fixture.registry.createCandidate(
    {
      definition: childDef,
      changeSummary: "child inline",
      mutationId: "m-child-inline",
      expectedRevision: 0,
    },
    agentContext,
  );

  const makeParent = (skillId: string, labelValue: unknown, targetRef: SkillRef): SkillDefinitionInput => ({
    kind: "derived",
    namespace: "fixture.game",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: { type: "exact", scheme: "fixture-build", value: "r1" },
    description: "Parent calling derived target.",
    inputContract: contractRef("fixture.derived.input"),
    outputContract: contractRef("fixture.derived.output"),
    execution: {
      type: "derived",
      artifact: {
        id: `${skillId}-ir`,
        version: "1",
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          root: call("nested", targetRef, {
            label: { type: "literal", value: labelValue },
          }),
          outputs: { result: { type: "ref", source: "call", callId: "nested", path: ["result"] } },
        }),
      },
    },
    dependencyRefs: [targetRef],
    lineage: { relation: "derived-from", sources: [targetRef] },
  });

  const validator = createSkillValidator({
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
  });
  const okParentDef = makeParent("parent-ok", "birch", childRef);
  const okParentRef = refOf(okParentDef);
  await fixture.registry.createCandidate(
    { definition: okParentDef, changeSummary: "ok parent", mutationId: "m-parent-ok", expectedRevision: 0 },
    agentContext,
  );
  const okOutcome = await validator.validate(okParentRef);
  assert.equal(okOutcome.status, "valid");

  const badParentDef = makeParent("parent-bad", 42, childRef);
  const badParentRef = refOf(badParentDef);
  await fixture.registry.createCandidate(
    { definition: badParentDef, changeSummary: "bad parent", mutationId: "m-parent-bad", expectedRevision: 0 },
    agentContext,
  );
  expectDiagnostic(
    await validator.validate(badParentRef),
    "contract_mismatch",
    "mismatched input type to nested derived skill",
  );

  // Corrupt target IR must fail closed rather than falling back to baseTargetInput.
  const corruptTargetView = await fixture.registry.getExact(childRef, agentContext);
  assert.equal(corruptTargetView.definition.kind, "derived");
  const corruptReader: SkillExactReader = {
    async getExact(ref) {
      if (ref.skillId === "child-inline" && corruptTargetView.definition.kind === "derived") {
        return {
          ...corruptTargetView,
          definition: {
            ...corruptTargetView.definition,
            execution: {
              type: "derived",
              artifact: { id: "corrupt", version: "1", content: "{not-json" },
            },
          },
        };
      }
      return fixture.reader.getExact(ref);
    },
  };
  expectDiagnostic(
    await createSkillValidator({
      reader: corruptReader,
      contractResolver: fixture.contractResolver,
    }).validate(okParentRef),
    "invalid_ir",
    "corrupt derived call target IR fails closed",
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillCondition, SkillValueExpression } from "@ludensagent/capabilities/ir/types";
import {
  assertSchemaAssignable,
  dataSchemaAtPath,
  expressionSchema,
  readContractDefinition,
  validateCondition,
  validateDataValue,
  validateExpressionRecord,
  type ContractDefinition,
  type DataFlowScope,
  type SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";

const stringSchema: SkillDataSchema = { type: "string" };
const numberSchema: SkillDataSchema = { type: "number" };
const booleanSchema: SkillDataSchema = { type: "boolean" };
const objectSchema: SkillDataSchema = {
  type: "object",
  fields: {
    name: stringSchema,
    count: numberSchema,
    tags: { type: "array", items: stringSchema, maxItems: 3 },
    optional: { type: "object", fields: { flag: booleanSchema } },
  },
  optional: ["optional"],
};

function expectFailure(
  action: () => unknown,
  code: string,
  label: string,
): void {
  assert.throws(
    action,
    (error: unknown) => {
      assert.ok(error instanceof SkillValidationFailure, `${label}: type`);
      assert.equal(error.code, code, `${label}: code`);
      return true;
    },
  );
}

function ref(
  source: "input" | "item" | "call",
  path: readonly string[],
  callId?: string,
): SkillValueExpression {
  return source === "call"
    ? { type: "ref", source, callId: callId!, path }
    : { type: "ref", source, path } as SkillValueExpression;
}

function scope(overrides: Partial<DataFlowScope> = {}): DataFlowScope {
  return {
    input: objectSchema,
    item: null,
    calls: new Map(),
    ...overrides,
  };
}

test("diagnostics bound long messages", () => {
  for (const [length, expected] of [
    [1024, "x".repeat(1024)],
    [1025, `${"x".repeat(1021)}...`],
  ] as const) {
    const failure = new SkillValidationFailure("invalid_ir", "ir.root", "x".repeat(length));
    assert.equal(failure.diagnostic().message, expected, `${length} characters`);
    assert.equal(failure.diagnostic().severity, "error");
  }
});

test("contract definitions validate exact refs and schemas", () => {
  const ref = { id: "fixture.contract", version: "1" };
  const valid = readContractDefinition(
    {
      ref,
      input: objectSchema,
      output: stringSchema,
    },
    ref,
  );
  assert.equal(valid.ref.id, "fixture.contract");
  assert.equal(valid.input.type, "object");
  assert.equal(valid.inputConstraints, undefined);

  const constrained = readContractDefinition(
    {
      ref,
      input: objectSchema,
      output: stringSchema,
      inputConstraints: {
        name: "non-empty text",
        count: "integer, 0 <= count <= 64",
      },
    },
    ref,
  );
  assert.deepEqual({ ...constrained.inputConstraints }, {
    name: "non-empty text",
    count: "integer, 0 <= count <= 64",
  });

  const scalarConstrained: SkillDataSchema = {
    type: "object",
    fields: {
      direction: {
        type: "string",
        enum: ["N", "S"],
        description: "compass direction",
      },
      distance: {
        type: "number",
        integer: true,
        minimum: 1,
        maximum: 8,
        unit: "block",
      },
    },
  };
  const parsedScalar = readContractDefinition(
    { ref, input: scalarConstrained, output: stringSchema },
    ref,
  );
  readContractDefinition(
    { ref, input: { type: "boolean", enum: [true, false] }, output: stringSchema },
    ref,
  );
  readContractDefinition(
    { ref, input: { type: "null", enum: [null] }, output: stringSchema },
    ref,
  );
  assert.equal(parsedScalar.input.type, "object");
  if (parsedScalar.input.type === "object") {
    assert.deepEqual({ ...parsedScalar.input.fields.direction }, {
      type: "string",
      enum: ["N", "S"],
      description: "compass direction",
    });
    assert.deepEqual({ ...parsedScalar.input.fields.distance }, {
      type: "number",
      integer: true,
      minimum: 1,
      maximum: 8,
      unit: "block",
    });
  }

  const constraintWideFields = Object.fromEntries(
    Array.from({ length: 33 }, (_, index) => [
      `field${index}`,
      stringSchema,
    ]),
  );
  const constraintWideSchema: SkillDataSchema = {
    type: "object",
    fields: constraintWideFields,
  };
  const longField = "x".repeat(129);
  const longNameSchema: SkillDataSchema = {
    type: "object",
    fields: { [longField]: stringSchema },
  };

  const cases: Array<[string, unknown, string]> = [
    ["non-object", [], "validation_unavailable"],
    ["unknown field", { ref, input: stringSchema, output: stringSchema, extra: 1 }, "validation_unavailable"],
    ["ref mismatch", { ref: { id: "other", version: "1" }, input: stringSchema, output: stringSchema }, "validation_unavailable"],
    ["bad schema type", { ref, input: { type: "date" }, output: stringSchema }, "validation_unavailable"],
    ["array without items", { ref, input: { type: "array" }, output: stringSchema }, "validation_unavailable"],
    ["bad optional", { ref, input: { type: "object", fields: { a: stringSchema }, optional: ["b"] }, output: stringSchema }, "validation_unavailable"],
    ["bad additional", { ref, input: { type: "object", fields: {}, additional: 1 }, output: stringSchema }, "validation_unavailable"],
    ["bad maxItems", { ref, input: { type: "array", items: stringSchema, maxItems: 0 }, output: stringSchema }, "validation_unavailable"],
    ["constraint on unknown field", { ref, input: objectSchema, output: stringSchema, inputConstraints: { missing: "x" } }, "validation_unavailable"],
    ["constraint text empty", { ref, input: objectSchema, output: stringSchema, inputConstraints: { name: "  " } }, "validation_unavailable"],
    ["constraint on non-object input", { ref, input: stringSchema, output: stringSchema, inputConstraints: { name: "x" } }, "validation_unavailable"],
    ["unknown contract field", { ref, input: objectSchema, output: stringSchema, inputConstraint: {} }, "validation_unavailable"],
    ["constraints not an object", { ref, input: objectSchema, output: stringSchema, inputConstraints: [] }, "validation_unavailable"],
    ["too many constraints", { ref, input: constraintWideSchema, output: stringSchema, inputConstraints: Object.fromEntries(Object.keys(constraintWideFields).map((key) => [key, "x"])) }, "validation_unavailable"],
    ["constraint field name too long", { ref, input: longNameSchema, output: stringSchema, inputConstraints: { [longField]: "x" } }, "validation_unavailable"],
    ["constraint field name empty", { ref, input: { type: "object", fields: { "": stringSchema } }, output: stringSchema, inputConstraints: { "": "x" } }, "validation_unavailable"],
    ["constraint text not a string", { ref, input: objectSchema, output: stringSchema, inputConstraints: { name: 1 } }, "validation_unavailable"],
    ["constraint text too long", { ref, input: objectSchema, output: stringSchema, inputConstraints: { name: "x".repeat(301) } }, "validation_unavailable"],
    ["empty enum", { ref, input: { type: "string", enum: [] }, output: stringSchema }, "validation_unavailable"],
    ["duplicate enum", { ref, input: { type: "string", enum: ["a", "a"] }, output: stringSchema }, "validation_unavailable"],
    ["enum type mismatch", { ref, input: { type: "string", enum: [1] }, output: stringSchema }, "validation_unavailable"],
    ["enum too long", { ref, input: { type: "string", enum: Array.from({ length: 65 }, (_, i) => `v${i}`) }, output: stringSchema }, "validation_unavailable"],
    ["integer on string", { ref, input: { type: "string", integer: true }, output: stringSchema }, "validation_unavailable"],
    ["non-finite minimum", { ref, input: { type: "number", minimum: Number.POSITIVE_INFINITY }, output: stringSchema }, "validation_unavailable"],
    ["non-finite maximum", { ref, input: { type: "number", maximum: Number.NaN }, output: stringSchema }, "validation_unavailable"],
    ["non-boolean integer", { ref, input: { type: "number", integer: "yes" }, output: stringSchema }, "validation_unavailable"],
    ["minimum above maximum", { ref, input: { type: "number", minimum: 2, maximum: 1 }, output: stringSchema }, "validation_unavailable"],
    ["empty unit", { ref, input: { type: "number", unit: "  " }, output: stringSchema }, "validation_unavailable"],
    ["empty description", { ref, input: { type: "boolean", description: "  " }, output: stringSchema }, "validation_unavailable"],
    ["integer enum with fraction", { ref, input: { type: "number", integer: true, enum: [1.5] }, output: stringSchema }, "validation_unavailable"],
  ];
  for (const [label, value, code] of cases) {
    expectFailure(
      () => readContractDefinition(value, ref),
      code,
      label,
    );
  }

  expectFailure(
    () =>
      readContractDefinition(
        { ref, input: null, output: stringSchema },
        ref,
      ),
    "validation_unavailable",
    "non-object schema",
  );
  expectFailure(
    () =>
      readContractDefinition(
        {
          ref,
          input: JSON.parse(
            '{"type":"object","fields":{"__proto__":{"type":"string"}}}',
          ),
          output: stringSchema,
        },
        ref,
      ),
    "validation_unavailable",
    "dangerous schema key",
  );
  let nested: Record<string, unknown> = { type: "string" };
  for (let index = 0; index < 17; index += 1) {
    nested = { type: "array", items: nested };
  }
  expectFailure(
    () =>
      readContractDefinition(
        { ref, input: nested, output: stringSchema },
        ref,
      ),
    "validation_unavailable",
    "deep schema",
  );
  const wideFields = Object.fromEntries(
    Array.from({ length: 129 }, (_, index) => [`f${index}`, stringSchema]),
  );
  expectFailure(
    () =>
      readContractDefinition(
        {
          ref,
          input: { type: "object", fields: wideFields },
          output: stringSchema,
        },
        ref,
      ),
    "validation_unavailable",
    "wide schema",
  );
});

test("schema paths traverse object fields but never array indices", () => {
  assert.equal(dataSchemaAtPath(objectSchema, []), objectSchema);
  assert.equal(dataSchemaAtPath(objectSchema, ["count"]), numberSchema);
  assert.equal(
    dataSchemaAtPath(objectSchema, ["tags"]),
    objectSchema.type === "object" ? objectSchema.fields.tags : undefined,
  );
  assert.equal(dataSchemaAtPath(objectSchema, ["tags", "0"]), undefined);
  assert.equal(dataSchemaAtPath(objectSchema, ["missing"]), undefined);
  assert.equal(dataSchemaAtPath(stringSchema, ["x"]), undefined);
});

test("concrete input values are validated without coercion", () => {
  const value = { name: "a", count: 1, tags: ["x"] };
  validateDataValue(objectSchema, value, "input");
  validateDataValue(objectSchema, { ...value, optional: { flag: true } }, "input");

  const cases: Array<[string, unknown, string]> = [
    ["missing required", { name: "a", count: 1 }, "contract_mismatch"],
    ["unknown field", { ...value, extra: 1 }, "contract_mismatch"],
    ["wrong primitive", { ...value, count: "1" }, "contract_mismatch"],
    ["not finite", { ...value, count: Number.POSITIVE_INFINITY }, "contract_mismatch"],
    ["too many array items", { ...value, tags: ["a", "b", "c", "d"] }, "contract_mismatch"],
    ["wrong array item", { ...value, tags: [1] }, "contract_mismatch"],
    ["wrong optional", { ...value, optional: { flag: "yes" } }, "contract_mismatch"],
    ["array for object", [], "contract_mismatch"],
    ["null for object", null, "contract_mismatch"],
  ];
  for (const [label, input, code] of cases) {
    expectFailure(
      () => validateDataValue(objectSchema, input, "input"),
      code,
      label,
    );
  }

  // Missing required field diagnostics report all missing required fields and
  // the compact object shape (up to 6 fields) so callers can recover in one
  // retry without guessing fields one at a time.
  const wideObjectSchema: SkillDataSchema = {
    type: "object",
    fields: {
      a: stringSchema,
      b: { type: "number", integer: true },
      c: { type: "boolean" },
      d: stringSchema,
      e: stringSchema,
      f: stringSchema,
      g: stringSchema,
      h: stringSchema,
      opt: { type: "boolean" },
    },
    optional: ["opt"],
  };
  const missingHintCases: Array<{
    readonly label: string;
    readonly input: Record<string, unknown>;
    readonly expectedPath: string;
    readonly expectedPatterns: readonly RegExp[];
  }> = [
    {
      label: "single missing required field includes object shape",
      input: { a: "x", b: 1, c: true, d: "d", e: "e", f: "f", g: "g" },
      expectedPath: "input.h",
      expectedPatterns: [
        /is required \(expected string\); object expects \{a: string, b: int, c: boolean, d: string, e: string, f: string, \.\.\.\}/,
      ],
    },
    {
      label: "multiple missing required fields list all missing keys and compact object hint",
      input: { a: "x" },
      expectedPath: "input.b",
      expectedPatterns: [
        /missing required fields: b, c, d, e, f, g, h/,
        /expected \{a: string, b: int, c: boolean, d: string, e: string, f: string, \.\.\.\}/,
      ],
    },
  ];
  for (const tc of missingHintCases) {
    let caught: unknown;
    try {
      validateDataValue(wideObjectSchema, tc.input, "input");
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof SkillValidationFailure, tc.label);
    assert.equal(caught.code, "contract_mismatch", tc.label);
    assert.equal(caught.path, tc.expectedPath, tc.label);
    for (const pattern of tc.expectedPatterns) {
      assert.match(caught.message, pattern, tc.label);
    }
  }

  validateDataValue({ type: "null" }, null, "value");
  expectFailure(() => validateDataValue({ type: "null" }, 0, "value"), "contract_mismatch", "null");
  validateDataValue({ type: "string" }, "x", "value");
  expectFailure(() => validateDataValue({ type: "string" }, 1, "value"), "contract_mismatch", "string");
  validateDataValue({ type: "number" }, 1, "value");
  expectFailure(() => validateDataValue({ type: "number" }, "1", "value"), "contract_mismatch", "number");
  validateDataValue({ type: "boolean" }, true, "value");
  expectFailure(() => validateDataValue({ type: "boolean" }, 0, "value"), "contract_mismatch", "boolean");
  expectFailure(
    () => validateDataValue({ type: "array", items: stringSchema }, {}, "value"),
    "contract_mismatch",
    "array value not array",
  );

  // Actionable contract_mismatch hints include compact expected shapes and unwrap guidance.
  const materialItemSchema: SkillDataSchema = {
    type: "object",
    fields: {
      name: stringSchema,
      count: { type: "number", integer: true },
      mode: { type: "string", enum: ["a", "b", "c", "d", "e", "f"] },
      d1: stringSchema,
      d2: stringSchema,
      d3: stringSchema,
      d4: stringSchema,
    },
    optional: ["count", "mode", "d1", "d2", "d3", "d4"],
  };
  const hintCases: ReadonlyArray<{
    readonly label: string;
    readonly schema: SkillDataSchema;
    readonly input: unknown;
    readonly expectMatch: RegExp;
  }> = [
    {
      label: "missing required array includes item object shape",
      schema: {
        type: "object",
        fields: {
          steps: {
            type: "array",
            items: {
              type: "object",
              fields: {
                kind: { type: "string", enum: ["put", "take"] },
                count: { type: "number", integer: true },
              },
              optional: ["count"],
            },
          },
        },
      },
      input: {},
      expectMatch: /is required \(expected array<\{kind: \{"put"\|"take"\}, count\?: int\}>\)/,
    },
    {
      label: "wrapped nested object matching allowed keys gives unwrap guidance",
      schema: materialItemSchema,
      input: { item: { name: "item_a", count: 4 } },
      expectMatch:
        /is not a contract field \(allowed fields: name, count.*pass those fields directly on inputs without wrapping in "item"/,
    },
    {
      label: "unknown scalar field includes compact object shape with truncation",
      schema: materialItemSchema,
      input: { name: "item_a", bogus: 1 },
      expectMatch:
        /is not a contract field \(allowed fields: name, count.*expected \{name: string, count\?: int, mode\?: \{"a"\|"b"\|"c"\|"d"\|"e"\|\.\.\.\}, .*\.\.\.\}/,
    },
    {
      label: "unknown field on empty object schema omits allowed fields",
      schema: { type: "object", fields: {} },
      input: { extra: 1 },
      expectMatch: /^is not a contract field$/,
    },
    {
      label: "non-array value includes expected array shape",
      schema: { type: "array", items: stringSchema },
      input: "not-an-array",
      expectMatch: /must be an array \(expected array<string>\)/,
    },
    {
      label: "wrong container type includes expected object shape",
      schema: {
        type: "object",
        fields: {
          empty: { type: "object", fields: {} },
          nested: { type: "object", fields: { x: numberSchema } },
        },
      },
      input: "bad",
      expectMatch: /must be an object \(expected \{empty: object, nested: object\}\)/,
    },
    {
      label: "empty object schema renders {}",
      schema: { type: "object", fields: {} },
      input: 42,
      expectMatch: /must be an object \(expected \{\}\)/,
    },
  ];
  for (const testCase of hintCases) {
    assert.throws(
      () => validateDataValue(testCase.schema, testCase.input, "inputs"),
      (error: unknown) =>
        error instanceof Error &&
        testCase.expectMatch.test(error.message),
      testCase.label,
    );
  }
  expectFailure(
    () => validateDataValue(objectSchema, new Date(), "value"),
    "contract_mismatch",
    "non-plain object value",
  );
  expectFailure(
    () =>
      validateDataValue(
        { type: "object", fields: {}, additional: true },
        JSON.parse('{"__proto__":1}'),
        "value",
      ),
    "contract_mismatch",
    "dangerous value key",
  );
});

test("scalar constraints validate values and stay provable", () => {
  const constrained: SkillDataSchema = {
    type: "object",
    fields: {
      direction: { type: "string", enum: ["N", "NE", "E"] },
      pitch: {
        type: "number",
        unit: "rad",
        minimum: -1.5708,
        maximum: 1.5708,
      },
      count: { type: "number", integer: true, minimum: 1, maximum: 8 },
      label: { type: "string", description: "free text" },
    },
  };
  validateDataValue(
    constrained,
    { direction: "N", pitch: 0.5, count: 3, label: "x" },
    "inputs",
  );
  const invalid: Array<[string, unknown, string, RegExp]> = [
    [
      "enum member",
      { direction: "S", pitch: 0, count: 1, label: "x" },
      "inputs.direction",
      /must be one of/,
    ],
    [
      "below minimum",
      { direction: "N", pitch: -2, count: 1, label: "x" },
      "inputs.pitch",
      /must be at least -1\.5708/,
    ],
    [
      "above maximum",
      { direction: "N", pitch: 2, count: 1, label: "x" },
      "inputs.pitch",
      /must be at most 1\.5708/,
    ],
    [
      "non-integer",
      { direction: "N", pitch: 0, count: 1.5, label: "x" },
      "inputs.count",
      /must be an integer/,
    ],
  ];
  for (const [label, value, path, message] of invalid) {
    assert.throws(
      () => validateDataValue(constrained, value, "inputs"),
      (error: unknown) => {
        assert.ok(error instanceof SkillValidationFailure, label);
        const diagnostic = error.diagnostic();
        assert.equal(diagnostic.path, path, label);
        assert.match(diagnostic.message, message, label);
        return true;
      },
      label,
    );
  }

  assertSchemaAssignable(
    {
      type: "number",
      enum: [3],
      minimum: 3,
      maximum: 3,
      integer: true,
    },
    { type: "number", integer: true, minimum: 1, maximum: 8 },
    "n",
  );
  // An integer-valued enum proves integrality and its bounds without explicit
  // constraints.
  assertSchemaAssignable(
    { type: "number", enum: [3] },
    { type: "number", integer: true, minimum: 1, maximum: 8 },
    "n",
  );
  assertSchemaAssignable(
    { type: "number", unit: "rad" },
    { type: "number", unit: "rad" },
    "n",
  );
  assertSchemaAssignable(
    { type: "string", enum: ["N", "S"] },
    { type: "string", enum: ["N", "S", "E"] },
    "s",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        { type: "string", enum: ["N", "W"] },
        { type: "string", enum: ["N", "S"] },
        "s",
      ),
    "contract_mismatch",
    "enum outside the allowed set",
  );
  const unprovable: Array<[string, SkillDataSchema, SkillDataSchema]> = [
    ["integer", numberSchema, { type: "number", integer: true }],
    ["enum", stringSchema, { type: "string", enum: ["a"] }],
    [
      "upper bound",
      { type: "number", minimum: 0, maximum: 10 },
      { type: "number", maximum: 8 },
    ],
    [
      "unit",
      { type: "number", unit: "deg" },
      { type: "number", unit: "rad" },
    ],
    ["missing unit", { type: "number" }, { type: "number", unit: "rad" }],
    [
      "enum below bound",
      { type: "number", enum: [0] },
      { type: "number", minimum: 1 },
    ],
    ["missing lower bound", { type: "number" }, { type: "number", minimum: 1 }],
    [
      "enum without numeric members cannot prove a bound",
      { type: "number", enum: ["x"] },
      { type: "number", minimum: 1 },
    ],
  ];
  for (const [label, actual, expected] of unprovable) {
    expectFailure(
      () => assertSchemaAssignable(actual, expected, "n"),
      "contract_mismatch",
      label,
    );
  }
});

test("schema assignability checks arrays, objects, and extras", () => {
  assertSchemaAssignable(stringSchema, stringSchema, "s");
  assertSchemaAssignable(
    { type: "array", items: stringSchema, maxItems: 2 },
    { type: "array", items: stringSchema, maxItems: 3 },
    "a",
  );
  expectFailure(
    () => assertSchemaAssignable(numberSchema, stringSchema, "s"),
    "contract_mismatch",
    "type mismatch",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        { type: "array", items: numberSchema },
        { type: "array", items: stringSchema },
        "a",
      ),
    "contract_mismatch",
    "array items",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        { type: "array", items: stringSchema, maxItems: 4 },
        { type: "array", items: stringSchema, maxItems: 3 },
        "a",
      ),
    "contract_mismatch",
    "array maxItems",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        { type: "object", fields: {} },
        objectSchema,
        "o",
      ),
    "contract_mismatch",
    "missing required object field",
  );
  assertSchemaAssignable(
    { type: "object", fields: { name: stringSchema } },
    {
      type: "object",
      fields: { name: stringSchema, count: numberSchema },
      optional: ["count"],
    },
    "o",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        { type: "object", fields: { extra: stringSchema } },
        { type: "object", fields: {} },
        "o",
      ),
    "contract_mismatch",
    "extra object field",
  );
  assertSchemaAssignable(
    { type: "object", fields: { extra: stringSchema } },
    { type: "object", fields: {}, additional: true },
    "o",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        {
          type: "object",
          fields: { name: stringSchema },
          optional: ["name"],
        },
        { type: "object", fields: { name: stringSchema } },
        "o",
      ),
    "contract_mismatch",
    "optional actual field against required expected field",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        { type: "object", fields: {}, additional: true },
        { type: "object", fields: {} },
        "o",
      ),
    "contract_mismatch",
    "open actual object against closed expected object",
  );
  expectFailure(
    () =>
      assertSchemaAssignable(
        { type: "array", items: stringSchema },
        { type: "array", items: stringSchema, maxItems: 3 },
        "a",
      ),
    "contract_mismatch",
    "unbounded actual array against bounded expected array",
  );
});

test("expression types resolve input, item, call, object, and array values", () => {
  const calls = new Map<string, SkillDataSchema>([
    ["move", { type: "object", fields: { result: stringSchema } }],
  ]);
  const flow = scope({ calls, item: stringSchema });

  assert.deepEqual(expressionSchema(ref("input", ["count"]), flow, "e"), numberSchema);
  assert.deepEqual(expressionSchema(ref("item", []), flow, "e"), stringSchema);
  assert.deepEqual(
    expressionSchema(ref("call", ["result"], "move"), flow, "e"),
    stringSchema,
  );
  assert.deepEqual(
    expressionSchema({ type: "literal", value: null }, flow, "e"),
    { type: "null", enum: [null] },
  );
  // A literal proves its own value, exact bounds and integrality so it can
  // satisfy a constrained target contract.
  assert.deepEqual(
    expressionSchema({ type: "literal", value: 1 }, flow, "e"),
    {
      type: "number",
      enum: [1],
      minimum: 1,
      maximum: 1,
      integer: true,
    },
  );
  assert.deepEqual(
    expressionSchema({ type: "literal", value: "x" }, flow, "e"),
    { type: "string", enum: ["x"] },
  );
  assert.deepEqual(
    expressionSchema({ type: "literal", value: true }, flow, "e"),
    { type: "boolean", enum: [true] },
  );
  const objectExpression = expressionSchema(
    {
      type: "object",
      fields: { name: ref("input", ["name"]) },
    },
    flow,
    "e",
  );
  assert.equal(objectExpression.type, "object");
  if (objectExpression.type === "object") {
    assert.deepEqual(objectExpression.fields.name, stringSchema);
  }
  assert.deepEqual(
    expressionSchema(
      {
        type: "array",
        items: [ref("item", []), ref("item", [])],
      },
      flow,
      "e",
    ),
    { type: "array", items: stringSchema, maxItems: 2 },
  );

  const failures: Array<[string, SkillValueExpression, DataFlowScope, string]> = [
    ["missing input", ref("input", ["missing"]), scope(), "dataflow_invalid"],
    ["item outside foreach", ref("item", []), scope(), "dataflow_invalid"],
    ["item path missing", ref("item", ["x"]), flow, "dataflow_invalid"],
    ["future call", ref("call", ["result"], "later"), flow, "dataflow_invalid"],
    ["call path missing", ref("call", ["x"], "move"), flow, "dataflow_invalid"],
    [
      "mixed array",
      { type: "array", items: [ref("item", []), { type: "literal", value: 1 }] },
      flow,
      "contract_mismatch",
    ],
    [
      "non-finite literal",
      { type: "literal", value: Number.POSITIVE_INFINITY },
      flow,
      "dataflow_invalid",
    ],
  ];
  for (const [label, expression, flowScope, code] of failures) {
    expectFailure(
      () => expressionSchema(expression, flowScope, "e"),
      code,
      label,
    );
  }
});

test("expression records enforce required, optional, and additional fields", () => {
  const expected: SkillDataSchema = {
    type: "object",
    fields: { name: stringSchema, count: numberSchema },
    optional: ["count"],
  };
  validateExpressionRecord(
    { name: ref("input", ["name"]) },
    expected,
    scope(),
    "map",
  );
  validateExpressionRecord(
    {
      name: ref("input", ["name"]),
      count: ref("input", ["count"]),
    },
    expected,
    scope(),
    "map",
  );
  expectFailure(
    () => validateExpressionRecord({}, expected, scope(), "map"),
    "contract_mismatch",
    "missing required",
  );
  expectFailure(
    () =>
      validateExpressionRecord(
        {
          name: ref("input", ["name"]),
          extra: ref("input", ["name"]),
        },
        expected,
        scope(),
        "map",
      ),
    "contract_mismatch",
    "extra field",
  );
  expectFailure(
    () =>
      validateExpressionRecord(
        { name: { type: "literal", value: 1 } },
        expected,
        scope(),
        "map",
      ),
    "contract_mismatch",
    "wrong type",
  );
  expectFailure(
    () =>
      validateExpressionRecord(
        { name: ref("input", ["name"]) },
        stringSchema,
        scope(),
        "map",
      ),
    "contract_mismatch",
    "non-object contract",
  );
  validateExpressionRecord(
    {
      name: ref("input", ["name"]),
      extra: ref("input", ["name"]),
    },
    { ...expected, additional: true },
    scope(),
    "map",
  );
  expectFailure(
    () =>
      validateExpressionRecord(
        {
          name: ref("input", ["name"]),
          extra: ref("input", ["missing"]),
        },
        { ...expected, additional: true },
        scope(),
        "map",
      ),
    "dataflow_invalid",
    "additional field ref must still be reachable",
  );
});

test("conditions are typed and reject unknown shapes", () => {
  const flow = scope({ item: stringSchema });
  const conditions: SkillCondition[] = [
    {
      op: "compare",
      cmp: "eq",
      left: ref("input", ["name"]),
      right: { type: "literal", value: "x" },
    },
    {
      op: "compare",
      cmp: "neq",
      left: ref("input", ["count"]),
      right: { type: "literal", value: 1 },
    },
    {
      op: "compare",
      cmp: "lt",
      left: ref("input", ["count"]),
      right: { type: "literal", value: 2 },
    },
    { op: "exists", value: ref("input", ["name"]) },
    { op: "not", value: { op: "exists", value: ref("item", []) } },
    {
      op: "and",
      values: [
        { op: "exists", value: ref("input", ["name"]) },
        { op: "exists", value: ref("item", []) },
      ],
    },
    {
      op: "or",
      values: [
        { op: "exists", value: ref("input", ["name"]) },
        { op: "exists", value: ref("item", []) },
      ],
    },
  ];
  conditions.forEach((condition, index) =>
    validateCondition(condition, flow, `c${index}`),
  );

  expectFailure(
    () =>
      validateCondition(
        {
          op: "compare",
          cmp: "lt",
          left: ref("input", ["name"]),
          right: { type: "literal", value: 1 },
        },
        flow,
        "c",
      ),
    "dataflow_invalid",
    "ordering on strings",
  );
  expectFailure(
    () =>
      validateCondition(
        {
          op: "compare",
          cmp: "eq",
          left: ref("input", ["name"]),
          right: { type: "literal", value: 1 },
        },
        flow,
        "c",
      ),
    "dataflow_invalid",
    "type mismatch",
  );
  expectFailure(
    () =>
      validateCondition(
        {
          op: "eq",
          cmp: "eq",
          left: ref("input", ["name"]),
          right: { type: "literal", value: "x" },
        } as never,
        flow,
        "c",
      ),
    "dataflow_invalid",
    "unsupported condition",
  );
  expectFailure(
    () =>
      validateCondition(
        {
          op: "compare",
          cmp: "eq",
          left: { type: "object", fields: {} },
          right: { type: "object", fields: {} },
        },
        flow,
        "c",
      ),
    "dataflow_invalid",
    "object comparison",
  );
});

test("expression records interpret numeric literals in target contract units while still checking reference units", () => {
  const moveStepSchema: SkillDataSchema = {
    type: "object",
    fields: {
      distance: {
        type: "number",
        integer: true,
        minimum: 1,
        maximum: 8,
        unit: "block",
      },
      maxDurationMs: {
        type: "number",
        integer: true,
        minimum: 100,
        maximum: 30_000,
        unit: "ms",
      },
      offset: {
        type: "object",
        fields: {
          dx: { type: "number", unit: "block" },
        },
      },
      waypoints: {
        type: "array",
        maxItems: 2,
        items: { type: "number", unit: "block" },
      },
    },
    optional: ["offset", "waypoints"],
  };

  const flow = scope({
    calls: new Map<string, SkillDataSchema>([
      [
        "step_unitless",
        { type: "object", fields: { count: { type: "number", integer: true, minimum: 1, maximum: 8 } } },
      ],
      [
        "step_ms",
        { type: "object", fields: { elapsed: { type: "number", integer: true, minimum: 1, maximum: 8, unit: "ms" } } },
      ],
      [
        "step_block",
        { type: "object", fields: { moved: { type: "number", integer: true, minimum: 1, maximum: 8, unit: "block" } } },
      ],
    ]),
  });

  // Valid numeric literals (top-level, nested object, and array) satisfy target units.
  validateExpressionRecord(
    {
      distance: { type: "literal", value: 3 },
      maxDurationMs: { type: "literal", value: 2000 },
      offset: { type: "object", fields: { dx: { type: "literal", value: 1.5 } } },
      waypoints: {
        type: "array",
        items: [
          { type: "literal", value: 1 },
          { type: "literal", value: 2 },
        ],
      },
    },
    moveStepSchema,
    flow,
    "steps[0].inputs",
  );

  // Valid $from reference with matching unit also succeeds.
  validateExpressionRecord(
    {
      distance: ref("call", ["moved"], "step_block"),
      maxDurationMs: { type: "literal", value: 2000 },
    },
    moveStepSchema,
    flow,
    "steps[1].inputs",
  );

  const rejectedCases: readonly {
    readonly name: string;
    readonly inputs: Readonly<Record<string, SkillValueExpression>>;
    readonly pattern: RegExp;
  }[] = [
    {
      name: "numeric literal above maximum still fails",
      inputs: {
        distance: { type: "literal", value: 12 },
        maxDurationMs: { type: "literal", value: 2000 },
      },
      pattern: /maximum 8/,
    },
    {
      name: "non-integer numeric literal still fails integer check",
      inputs: {
        distance: { type: "literal", value: 2.5 },
        maxDurationMs: { type: "literal", value: 2000 },
      },
      pattern: /integer/,
    },
    {
      name: "unitless $from reference still fails unit proof",
      inputs: {
        distance: ref("call", ["count"], "step_unitless"),
        maxDurationMs: { type: "literal", value: 2000 },
      },
      pattern: /expected unit block/,
    },
    {
      name: "mismatched $from unit still fails",
      inputs: {
        distance: ref("call", ["elapsed"], "step_ms"),
        maxDurationMs: { type: "literal", value: 2000 },
      },
      pattern: /unit ms does not match block/,
    },
    {
      name: "array literal exceeding maxItems still fails",
      inputs: {
        distance: { type: "literal", value: 3 },
        maxDurationMs: { type: "literal", value: 2000 },
        waypoints: {
          type: "array",
          items: [
            { type: "literal", value: 1 },
            { type: "literal", value: 2 },
            { type: "literal", value: 3 },
          ],
        },
      },
      pattern: /bounded by 2/,
    },
  ];
  for (const entry of rejectedCases) {
    assert.throws(
      () =>
        validateExpressionRecord(
          entry.inputs,
          moveStepSchema,
          flow,
          "steps[0].inputs",
        ),
      (error: unknown) => {
        assert.ok(error instanceof SkillValidationFailure, entry.name);
        assert.equal(error.code, "contract_mismatch", entry.name);
        assert.match(error.message, entry.pattern, entry.name);
        return true;
      },
    );
  }
});

test("requiredAnyOf validates schema definitions, runtime values, assignability, and IR expression records", () => {
  const contractRef = { id: "fixture.retreat", version: "2" };
  const retreatSchema: SkillDataSchema = {
    type: "object",
    fields: {
      fromEntityId: stringSchema,
      fromPosition: {
        type: "object",
        fields: { x: numberSchema, y: numberSchema, z: numberSchema },
      },
      distance: numberSchema,
    },
    optional: ["fromEntityId", "fromPosition", "distance"],
    requiredAnyOf: [["fromEntityId", "fromPosition"]],
  };

  const parsed = readContractDefinition(
    { ref: contractRef, input: retreatSchema, output: stringSchema },
    contractRef,
  );
  assert.equal(parsed.input.type, "object");
  if (parsed.input.type === "object") {
    assert.deepEqual(parsed.input.requiredAnyOf, [["fromEntityId", "fromPosition"]]);
  }

  const invalidSchemas: ReadonlyArray<readonly [string, unknown]> = [
    ["non-array requiredAnyOf", { type: "object", fields: { a: stringSchema, b: stringSchema }, requiredAnyOf: "a" }],
    ["empty requiredAnyOf", { type: "object", fields: { a: stringSchema, b: stringSchema }, requiredAnyOf: [] }],
    [
      "too many requiredAnyOf groups",
      {
        type: "object",
        fields: { a: stringSchema, b: stringSchema },
        requiredAnyOf: Array.from({ length: 17 }, () => ["a", "b"]),
      },
    ],
    ["group with fewer than 2 fields", { type: "object", fields: { a: stringSchema, b: stringSchema }, requiredAnyOf: [["a"]] }],
    ["group with non-string entry", { type: "object", fields: { a: stringSchema, b: stringSchema }, requiredAnyOf: [["a", 1]] }],
    ["group with duplicate field", { type: "object", fields: { a: stringSchema, b: stringSchema }, requiredAnyOf: [["a", "a"]] }],
    ["group naming unknown field", { type: "object", fields: { a: stringSchema }, requiredAnyOf: [["a", "missing"]] }],
    ["requiredAnyOf on non-object", { type: "string", requiredAnyOf: [["a", "b"]] }],
  ];
  for (const [label, input] of invalidSchemas) {
    expectFailure(
      () => readContractDefinition({ ref: contractRef, input, output: stringSchema }, contractRef),
      "validation_unavailable",
      label,
    );
  }

  // Runtime value validation.
  const validValues: ReadonlyArray<readonly [string, unknown]> = [
    ["first field only", { fromEntityId: "42" }],
    ["second field only", { fromPosition: { x: 1, y: 64, z: 2 } }],
    ["both fields", { fromEntityId: "42", fromPosition: { x: 1, y: 64, z: 2 }, distance: 8 }],
  ];
  for (const [label, value] of validValues) {
    assert.doesNotThrow(() => validateDataValue(retreatSchema, value, "inputs"), label);
  }
  assert.throws(
    () => validateDataValue(retreatSchema, { distance: 8 }, "inputs"),
    (error: unknown) => {
      assert.ok(error instanceof SkillValidationFailure);
      assert.equal(error.code, "contract_mismatch");
      assert.match(error.message, /must provide at least one of: fromEntityId, fromPosition/);
      return true;
    },
  );

  // Static schema assignability.
  const assignableSources: ReadonlyArray<readonly [string, SkillDataSchema]> = [
    [
      "required field satisfies requiredAnyOf group",
      {
        type: "object",
        fields: { fromEntityId: stringSchema, distance: numberSchema },
        optional: ["distance"],
      },
    ],
    [
      "matching requiredAnyOf satisfies target group",
      {
        type: "object",
        fields: {
          fromEntityId: stringSchema,
          fromPosition: {
            type: "object",
            fields: { x: numberSchema, y: numberSchema, z: numberSchema },
          },
        },
        optional: ["fromEntityId", "fromPosition"],
        requiredAnyOf: [["fromEntityId", "fromPosition"]],
      },
    ],
  ];
  for (const [label, source] of assignableSources) {
    assert.doesNotThrow(
      () => assertSchemaAssignable(source, retreatSchema, "inputs"),
      label,
    );
  }

  const unassignableSources: ReadonlyArray<readonly [string, SkillDataSchema]> = [
    [
      "all optional without requiredAnyOf fails",
      {
        type: "object",
        fields: { fromEntityId: stringSchema, distance: numberSchema },
        optional: ["fromEntityId", "distance"],
      },
    ],
    [
      "wider source requiredAnyOf does not guarantee target group",
      {
        type: "object",
        fields: {
          fromEntityId: stringSchema,
          fromPosition: {
            type: "object",
            fields: { x: numberSchema, y: numberSchema, z: numberSchema },
          },
          distance: numberSchema,
        },
        optional: ["fromEntityId", "fromPosition", "distance"],
        requiredAnyOf: [["fromEntityId", "distance"]],
      },
    ],
  ];
  for (const [label, source] of unassignableSources) {
    expectFailure(
      () => assertSchemaAssignable(source, retreatSchema, "inputs"),
      "contract_mismatch",
      label,
    );
  }

  // Static IR expression-record validation (catches missing origin in reflex/derived branches).
  const flow = scope({
    input: {
      type: "object",
      fields: {
        entityId: stringSchema,
        pos: {
          type: "object",
          fields: { x: numberSchema, y: numberSchema, z: numberSchema },
        },
      },
    },
  });
  assert.doesNotThrow(() =>
    validateExpressionRecord(
      { fromEntityId: ref("input", ["entityId"]), distance: { type: "literal", value: 8 } },
      retreatSchema,
      flow,
      "steps[0].inputs",
    ),
  );
  assert.doesNotThrow(() =>
    validateExpressionRecord(
      { fromPosition: ref("input", ["pos"]), distance: { type: "literal", value: 8 } },
      retreatSchema,
      flow,
      "steps[0].inputs",
    ),
  );
  assert.throws(
    () =>
      validateExpressionRecord(
        { distance: { type: "literal", value: 8 } },
        retreatSchema,
        flow,
        "steps[0].inputs",
      ),
    (error: unknown) => {
      assert.ok(error instanceof SkillValidationFailure);
      assert.equal(error.code, "contract_mismatch");
      assert.match(error.message, /must provide at least one of: fromEntityId, fromPosition/);
      return true;
    },
  );
});

import assert from "node:assert/strict";
import test from "node:test";

import type { ToolArgumentIssue } from "@ludensagent/core/tools/types.ts";
import {
  validateToolArguments,
  validateToolParameterSchema,
} from "@ludensagent/core/tools/validation.ts";

interface ArgumentCase {
  name: string;
  schema: Record<string, unknown>;
  args: Record<string, unknown>;
  expected: ToolArgumentIssue[];
}

const objectSchema: Record<string, unknown> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const argumentCases: ArgumentCase[] = [
  {
    name: "accepts a fully valid object",
    schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        count: { type: "integer" },
        ratio: { type: "number" },
        enabled: { type: "boolean" },
        kind: { type: "string", enum: ["a", "b"] },
        tags: { type: "array", items: { type: "string" } },
        nested: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
      },
      required: ["text", "count"],
      additionalProperties: false,
    },
    args: {
      text: "hello",
      count: 2,
      ratio: 1.5,
      enabled: true,
      kind: "a",
      tags: ["x", "y"],
      nested: { id: "n1" },
    },
    expected: [],
  },
  {
    name: "reports missing required properties",
    schema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    args: {},
    expected: [{ path: "/text", message: "is required" }],
  },
  {
    name: "treats undefined required values as missing",
    schema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    args: { text: undefined },
    expected: [{ path: "/text", message: "is required" }],
  },
  {
    name: "reports type mismatches",
    schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        count: { type: "integer" },
        enabled: { type: "boolean" },
        list: { type: "array" },
        nested: { type: "object" },
      },
    },
    args: {
      text: 1,
      count: 1.5,
      enabled: "yes",
      list: {},
      nested: [],
    },
    expected: [
      { path: "/text", message: "expected string" },
      { path: "/count", message: "expected integer" },
      { path: "/enabled", message: "expected boolean" },
      { path: "/list", message: "expected array" },
      { path: "/nested", message: "expected object" },
    ],
  },
  {
    name: "rejects non-finite numbers",
    schema: {
      type: "object",
      properties: { value: { type: "number" } },
    },
    args: { value: Number.POSITIVE_INFINITY },
    expected: [{ path: "/value", message: "expected number" }],
  },
  {
    name: "reports enum mismatches",
    schema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["a", "b"] } },
    },
    args: { kind: "c" },
    expected: [
      { path: "/kind", message: "must be one of the allowed values" },
    ],
  },
  {
    name: "rejects undeclared properties when additionalProperties is false",
    schema: {
      type: "object",
      properties: { text: { type: "string" } },
      additionalProperties: false,
    },
    args: { text: "ok", extra: true },
    expected: [
      { path: "/extra", message: "is not an allowed property" },
    ],
  },
  {
    name: "allows undeclared properties when additionalProperties is not false",
    schema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
    args: { text: "ok", extra: true },
    expected: [],
  },
  {
    name: "validates array items with JSON Pointer paths",
    schema: {
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" } },
      },
    },
    args: { tags: ["ok", 2] },
    expected: [{ path: "/tags/1", message: "expected string" }],
  },
  {
    name: "validates nested object required properties",
    schema: {
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    args: { nested: {} },
    expected: [{ path: "/nested/id", message: "is required" }],
  },
  {
    name: "escapes JSON Pointer special characters",
    schema: {
      type: "object",
      properties: { "a/b~c": { type: "string" } },
      required: ["a/b~c"],
    },
    args: {},
    expected: [{ path: "/a~1b~0c", message: "is required" }],
  },
  {
    name: "ignores unsupported property types",
    schema: {
      type: "object",
      properties: {
        unknown: { type: "null" },
        freeform: {},
        malformed: "not-a-schema",
      },
    },
    args: { unknown: 1, freeform: { any: true }, malformed: 2 },
    expected: [],
  },
  {
    name: "validates one level of nested object properties",
    schema: {
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    args: { nested: { id: 1 } },
    expected: [{ path: "/nested/id", message: "expected string" }],
  },
  {
    name: "stops validation beyond the documented nesting depth",
    schema: {
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: {
            deeper: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          },
        },
      },
    },
    args: { nested: { deeper: {} } },
    expected: [],
  },
  {
    name: "stops array item validation at the documented depth",
    schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
      },
    },
    args: { items: [{}] },
    expected: [],
  },
];

test("validateToolArguments covers the supported schema subset", async (t) => {
  for (const testCase of argumentCases) {
    await t.test(testCase.name, () => {
      assert.deepEqual(
        validateToolArguments(testCase.schema, testCase.args),
        testCase.expected
      );
    });
  }
});

test("validateToolArguments rejects non-object arguments and schemas", () => {
  assert.deepEqual(
    validateToolArguments(objectSchema, [] as unknown as Record<string, unknown>),
    [{ path: "", message: "arguments must be an object" }]
  );
  assert.deepEqual(validateToolArguments({ type: "string" }, {}), [
    { path: "", message: "tool schema must be an object schema" },
  ]);
});

test("validateToolArguments caps issue output", () => {
  const properties = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `p${index + 1}`,
      { type: "string" },
    ])
  );
  const issues = validateToolArguments(
    {
      type: "object",
      properties,
      required: Object.keys(properties),
    },
    {}
  );
  assert.equal(issues.length, 10);
  assert.deepEqual(
    issues.slice(0, 9).map((issue) => issue.path),
    Array.from({ length: 9 }, (_, index) => `/p${index + 1}`)
  );
  assert.deepEqual(issues[9], {
    path: "",
    message: "additional issues omitted",
  });
});

test("validateToolParameterSchema accepts and rejects schema shapes", () => {
  const validCases: Array<{ name: string; schema: unknown }> = [
    { name: "empty object schema", schema: { type: "object" } },
    {
      name: "object schema with properties and required",
      schema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    },
    {
      name: "unknown keywords are allowed",
      schema: {
        type: "object",
        properties: { id: { type: "string", pattern: "^a" } },
      },
    },
    {
      name: "enum values match the declared type",
      schema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["a", "b"] },
          anyPrimitive: { enum: ["a", 1, true, null] },
        },
      },
    },
    {
      name: "array items and object properties are object schemas",
      schema: {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
          nested: { type: "object", properties: { id: { type: "string" } } },
        },
      },
    },
    {
      name: "schema beyond the validation depth is not inspected",
      schema: {
        type: "object",
        properties: {
          first: {
            type: "object",
            properties: {
              second: {
                type: "object",
                properties: { third: { type: "string", enum: [1] } },
              },
            },
          },
        },
      },
    },
  ];
  for (const testCase of validCases) {
    assert.deepEqual(
      validateToolParameterSchema(testCase.schema),
      [],
      testCase.name
    );
  }

  const invalidCases: Array<{ name: string; schema: unknown }> = [
    { name: "non-object schema", schema: null },
    { name: "missing object type", schema: { properties: {} } },
    { name: "non-object properties", schema: { type: "object", properties: [] } },
    {
      name: "non-array required",
      schema: { type: "object", properties: {}, required: "id" },
    },
    {
      name: "non-string required entry",
      schema: { type: "object", properties: { id: {} }, required: [1] },
    },
    {
      name: "required references undeclared property",
      schema: { type: "object", properties: {}, required: ["id"] },
    },
    {
      name: "non-boolean additionalProperties",
      schema: { type: "object", additionalProperties: "no" },
    },
    {
      name: "enum values do not match the declared type",
      schema: {
        type: "object",
        properties: { kind: { type: "string", enum: ["a", 1] } },
      },
    },
    {
      name: "empty enum",
      schema: {
        type: "object",
        properties: { kind: { type: "string", enum: [] } },
      },
    },
    {
      name: "non-primitive enum value",
      schema: {
        type: "object",
        properties: { kind: { enum: [{}] } },
      },
    },
    {
      name: "unsupported property type",
      schema: {
        type: "object",
        properties: { nothing: { type: "null" } },
      },
    },
    {
      name: "non-object property schema",
      schema: {
        type: "object",
        properties: { value: "string" },
      },
    },
    {
      name: "non-object array items",
      schema: {
        type: "object",
        properties: { tags: { type: "array", items: "string" } },
      },
    },
    {
      name: "non-object nested properties",
      schema: {
        type: "object",
        properties: { nested: { type: "object", properties: [] } },
      },
    },
    {
      name: "nested enum value does not match the declared type",
      schema: {
        type: "object",
        properties: {
          nested: {
            type: "object",
            properties: { kind: { type: "string", enum: [1] } },
          },
        },
      },
    },
    {
      name: "array item enum does not match the declared type",
      schema: {
        type: "object",
        properties: {
          kinds: {
            type: "array",
            items: { type: "string", enum: [1] },
          },
        },
      },
    },
  ];
  for (const testCase of invalidCases) {
    const problems = validateToolParameterSchema(testCase.schema);
    assert.ok(problems.length > 0, testCase.name);
  }
});

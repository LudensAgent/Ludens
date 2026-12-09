import assert from "node:assert/strict";
import test from "node:test";

import { ToolError } from "@ludensagent/core/tools/errors.ts";
import type { ToolErrorCode } from "@ludensagent/core/tools/errors.ts";
import {
  createToolRegistry,
  isToolExposureSnapshot,
} from "@ludensagent/core/tools/registry.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { testTool } from "./helpers.ts";

function expectToolError(
  fn: () => unknown,
  code: ToolErrorCode,
  label?: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(error instanceof ToolError, label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("registry registers, gets, lists, and unregisters tools", () => {
  const registry = createToolRegistry();
  const tool = testTool();
  registry.register(tool);
  const name = tool.name;

  const stored = registry.get(name);
  assert.ok(stored !== undefined);
  assert.deepEqual(stored, tool);
  assert.notEqual(stored, tool);

  stored.permissions.push("mutated");
  tool.name = "renamed";
  assert.deepEqual(registry.get(name)?.permissions, []);
  assert.equal(registry.get(name)?.name, name);

  assert.deepEqual(
    registry.list().map((registered) => registered.name),
    [name]
  );
  assert.equal(registry.unregister(name), true);
  assert.equal(registry.unregister(name), false);
  assert.equal(registry.get(name), undefined);
  assert.deepEqual(registry.list(), []);
});

test("registry rejects duplicate tool names", () => {
  const registry = createToolRegistry();
  registry.register(testTool());
  expectToolError(
    () => registry.register(testTool()),
    "duplicate_tool",
    "duplicate"
  );
});

test("registry validates tool definitions", () => {
  const base = testTool();
  const cases: Array<{
    name: string;
    tool: RegisteredTool;
    code: ToolErrorCode;
  }> = [
    {
      name: "empty name",
      tool: { ...base, name: "" },
      code: "invalid_tool_name",
    },
    {
      name: "name with a dot",
      tool: { ...base, name: "bad.name" },
      code: "invalid_tool_name",
    },
    {
      name: "name with a colon",
      tool: { ...base, name: "bad:name" },
      code: "invalid_tool_name",
    },
    {
      name: "name longer than 64 characters",
      tool: { ...base, name: "a".repeat(65) },
      code: "invalid_tool_name",
    },
    {
      name: "empty description",
      tool: { ...base, description: "" },
      code: "invalid_tool_definition",
    },
    {
      name: "whitespace-only description",
      tool: { ...base, description: " \n\t " },
      code: "invalid_tool_definition",
    },
    {
      name: "non-string description",
      tool: { ...base, description: 1 as unknown as string },
      code: "invalid_tool_definition",
    },
    {
      name: "parameters without object type",
      tool: { ...base, parameters: { properties: {} } },
      code: "invalid_tool_definition",
    },
    {
      name: "non-object parameters",
      tool: {
        ...base,
        parameters: [] as unknown as Record<string, unknown>,
      },
      code: "invalid_tool_definition",
    },
    {
      name: "invalid category",
      tool: {
        ...base,
        category: "invalid" as unknown as RegisteredTool["category"],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "invalid executionMode",
      tool: {
        ...base,
        executionMode: "later" as unknown as RegisteredTool["executionMode"],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "invalid sideEffect",
      tool: {
        ...base,
        sideEffect: "global" as unknown as RegisteredTool["sideEffect"],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "invalid availability",
      tool: {
        ...base,
        availability: "maybe" as unknown as RegisteredTool["availability"],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "empty version",
      tool: { ...base, version: "" },
      code: "invalid_tool_definition",
    },
    {
      name: "non-string permissions",
      tool: {
        ...base,
        permissions: [1] as unknown as string[],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "zero timeout",
      tool: { ...base, timeoutMs: 0 },
      code: "invalid_tool_definition",
    },
    {
      name: "fractional timeout",
      tool: { ...base, timeoutMs: 1.5 },
      code: "invalid_tool_definition",
    },
    {
      name: "non-object metadata",
      tool: {
        ...base,
        metadata: [] as unknown as Record<string, unknown>,
      },
      code: "invalid_tool_definition",
    },
    {
      name: "unknown external execution owner",
      tool: {
        ...base,
        externalExecutionOwner:
          "P6" as unknown as RegisteredTool["externalExecutionOwner"],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "non-function validator",
      tool: {
        ...base,
        validateArguments: "nope" as unknown as RegisteredTool["validateArguments"],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "non-function handler",
      tool: {
        ...base,
        handler: "nope" as unknown as RegisteredTool["handler"],
      },
      code: "invalid_tool_definition",
    },
    {
      name: "non-object tool",
      tool: null as unknown as RegisteredTool,
      code: "invalid_tool_definition",
    },
    {
      name: "enum value does not match type",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: { kind: { type: "string", enum: ["a", 1] } },
        },
      },
      code: "invalid_tool_definition",
    },
    {
      name: "empty enum",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: { kind: { type: "string", enum: [] } },
        },
      },
      code: "invalid_tool_definition",
    },
    {
      name: "non-primitive enum value",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: { kind: { enum: [{}] } },
        },
      },
      code: "invalid_tool_definition",
    },
    {
      name: "unsupported property type",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: { nothing: { type: "null" } },
        },
      },
      code: "invalid_tool_definition",
    },
    {
      name: "non-object property schema",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: { value: "string" },
        },
      },
      code: "invalid_tool_definition",
    },
    {
      name: "non-object array items",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: { list: { type: "array", items: "string" } },
        },
      },
      code: "invalid_tool_definition",
    },
    {
      name: "non-object nested properties",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: { nested: { type: "object", properties: [] } },
        },
      },
      code: "invalid_tool_definition",
    },
    {
      name: "nested enum value does not match type",
      tool: {
        ...base,
        parameters: {
          type: "object",
          properties: {
            nested: {
              type: "object",
              properties: { kind: { type: "string", enum: [1] } },
            },
          },
        },
      },
      code: "invalid_tool_definition",
    },
  ];

  for (const testCase of cases) {
    const registry = createToolRegistry();
    expectToolError(() => registry.register(testCase.tool), testCase.code, testCase.name);
  }
});

test("definitions expose only provider-facing fields and available tools", () => {
  const registry = createToolRegistry();
  registry.register(testTool({ name: "b__tool", availability: "limited" }));
  registry.register(testTool({ name: "a__tool", availability: "available" }));
  registry.register(testTool({ name: "c__tool", availability: "unavailable" }));
  registry.register(testTool({ name: "d__tool", availability: "unknown" }));

  const definitions = registry.definitions();
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    ["a__tool", "b__tool"]
  );
  for (const definition of definitions) {
    assert.deepEqual(Object.keys(definition).sort(), [
      "description",
      "name",
      "parameters",
    ]);
  }
});

test("snapshot pins tools against later registry changes", () => {
  const registry = createToolRegistry();
  registry.register(testTool({ name: "a__tool", version: "1.0.0" }));
  const snapshot = registry.snapshot();

  registry.unregister("a__tool");
  registry.register(testTool({ name: "a__tool", version: "2.0.0" }));

  assert.equal(registry.get("a__tool")?.version, "2.0.0");
  assert.equal(snapshot.get("a__tool")?.version, "1.0.0");
  assert.deepEqual(
    snapshot.definitions().map((definition) => definition.name),
    ["a__tool"]
  );

  snapshot.unregister("a__tool");
  assert.equal(registry.get("a__tool")?.version, "2.0.0");
});

test("definitions return sorted copies isolated from the registry", () => {
  const registry = createToolRegistry();
  registry.register(
    testTool({
      name: "z__tool",
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        additionalProperties: false,
      },
    })
  );
  registry.register(testTool({ name: "a__tool" }));

  const first = registry.definitions();
  assert.deepEqual(
    first.map((definition) => definition.name),
    ["a__tool", "z__tool"]
  );

  const mutated = first.find(
    (definition) => definition.name === "z__tool"
  );
  assert.ok(mutated !== undefined);
  mutated.description = "mutated";
  const properties = mutated.parameters.properties as Record<string, unknown>;
  properties.value = { type: "number" };
  first.length = 0;

  const second = registry.definitions();
  assert.equal(second.length, 2);
  const tool = second.find((definition) => definition.name === "z__tool");
  assert.ok(tool !== undefined);
  assert.equal(tool.description, "Test tool.");
  assert.deepEqual(
    (tool.parameters.properties as Record<string, unknown>).value,
    { type: "string" }
  );
});

test("tool exposure snapshots require registry methods and valid metadata", () => {
  const registry = createToolRegistry();
  const valid = {
    ...registry,
    exposure: {
      revision: 0,
      packages: [
        { id: "pkg", version: "1.0.0", contentHash: "abc" },
      ],
      guidance: "GUIDE",
      diagnostics: [],
    },
  };
  assert.equal(isToolExposureSnapshot(valid), true);
  assert.equal(isToolExposureSnapshot(registry), false);

  const invalid: Array<{ name: string; value: unknown }> = [
    { name: "null", value: null },
    { name: "primitive", value: 1 },
    { name: "negative revision", value: { ...valid, exposure: { ...valid.exposure, revision: -1 } } },
    { name: "packages not an array", value: { ...valid, exposure: { ...valid.exposure, packages: "pkg" } } },
    {
      name: "package ref missing content hash",
      value: {
        ...valid,
        exposure: {
          ...valid.exposure,
          packages: [{ id: "pkg", version: "1.0.0" }],
        },
      },
    },
    { name: "non-string guidance", value: { ...valid, exposure: { ...valid.exposure, guidance: 1 } } },
    { name: "non-string diagnostics", value: { ...valid, exposure: { ...valid.exposure, diagnostics: [1] } } },
    { name: "missing registry method", value: { ...valid, register: undefined } },
  ];
  for (const { name, value } of invalid) {
    assert.equal(isToolExposureSnapshot(value), false, name);
  }
});

test("definitions deep-copy nested array parameter values", () => {
  const registry = createToolRegistry();
  registry.register(
    testTool({
      name: "a__tool",
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["fast", "slow"] },
        },
        additionalProperties: false,
      },
    })
  );

  const first = registry.definitions();
  const properties = first[0]!.parameters.properties as Record<
    string,
    { enum: string[] }
  >;
  properties.mode.enum.push("mutated");

  const second = registry.definitions();
  const original = second[0]!.parameters.properties as Record<
    string,
    { enum: string[] }
  >;
  assert.deepEqual(original.mode.enum, ["fast", "slow"]);
});

test("definitions support registration order for append-only disclosure", () => {
  const registry = createToolRegistry();
  registry.register(testTool({ name: "z__tool" }));
  registry.register(testTool({ name: "a__tool" }));

  assert.deepEqual(
    registry.definitions().map((definition) => definition.name),
    ["a__tool", "z__tool"]
  );
  assert.deepEqual(
    registry
      .definitions({ order: "registration" })
      .map((definition) => definition.name),
    ["z__tool", "a__tool"]
  );
  assert.throws(
    () => registry.definitions({ order: "sideways" as never }),
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "invalid_tool_definition"
  );
});

test("registration canonicalizes schema keys and trims descriptions", () => {
  const registry = createToolRegistry();
  registry.register(
    testTool({
      name: "canonical__tool",
      description: "  spaced description  ",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          z: {
            type: "object",
            properties: { b: { type: "string" }, a: { type: "number" } },
          },
          a: { type: "string" },
        },
      },
    })
  );

  const definition = registry.definitions()[0]!;
  assert.equal(definition.description, "spaced description");
  assert.deepEqual(Object.keys(definition.parameters), [
    "additionalProperties",
    "properties",
    "type",
  ]);
  const properties = definition.parameters.properties as Record<
    string,
    Record<string, unknown>
  >;
  assert.deepEqual(Object.keys(properties), ["a", "z"]);
  assert.deepEqual(Object.keys(properties.z!.properties as object), [
    "a",
    "b",
  ]);
});

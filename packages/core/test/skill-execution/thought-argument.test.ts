import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  readSkillSequenceArguments,
  readSkillStartArguments,
} from "@ludensagent/core/skill-execution/arguments.ts";
import { createSkillExecutionTools } from "@ludensagent/core/skill-execution/tools.ts";
import {
  validateToolArguments,
  validateToolParameterSchema,
} from "@ludensagent/core/tools";

const SKILL = {
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  contentHash: "sha256:abc",
};

describe("optional action thought argument on skill execution tools", () => {
  it("strips optional thought from skill__execute without altering inputs or rejecting edge values", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly thought: unknown;
    }> = [
      { name: "concise string", thought: "Heading north to scout." },
      { name: "empty string", thought: "" },
      { name: "over 50 chars", thought: "a".repeat(120) },
      { name: "over 1000 chars", thought: "x".repeat(1_500) },
      { name: "non-string malformed value", thought: { nested: 123 } },
      { name: "numeric value", thought: 42 },
    ];

    for (const testCase of cases) {
      const parsed = readSkillStartArguments({
        skill: SKILL,
        inputs: { x: 1, y: 2 },
        thought: testCase.thought,
      });
      assert.deepEqual(parsed.skill, SKILL, testCase.name);
      assert.deepEqual(parsed.inputs, { x: 1, y: 2 }, testCase.name);
      assert.equal("thought" in parsed, false, testCase.name);
    }

    assert.throws(
      () =>
        readSkillStartArguments({
          skill: SKILL,
          inputs: {},
          unexpected: true,
        }),
      /argument unexpected is not accepted/
    );
  });

  it("strips optional thought from skill__sequence without altering steps or limits", () => {
    const parsed = readSkillSequenceArguments({
      steps: [{ id: "s1", skill: SKILL, inputs: { dir: "north" } }],
      limits: { maxCalls: 2 },
      thought: "Two steps to cross the bridge.",
    });
    assert.equal(parsed.steps.length, 1);
    assert.deepEqual(parsed.limits, { maxCalls: 2 });
    assert.equal("thought" in parsed, false);

    assert.doesNotThrow(() =>
      readSkillSequenceArguments({
        steps: [{ id: "s1", skill: SKILL, inputs: {} }],
        thought: 999,
      })
    );
  });

  it("declares optional thought in JSON Schema only when includeThoughtArgument is enabled", () => {
    const baseOptions = {
      execution: {} as never,
      runtime: {} as never,
      materialStore: {} as never,
      adapter: { binding: { portId: "p", scopeId: "s" } } as never,
      resolve: {} as never,
      environmentFor: async () => ({}) as never,
    };
    const defaultTools = createSkillExecutionTools(baseOptions);
    for (const name of ["skill__execute", "skill__sequence"]) {
      const tool = defaultTools.find((entry) => entry.name === name);
      assert.ok(tool !== undefined, name);
      const props = tool.parameters.properties as Record<string, unknown>;
      assert.equal(
        "thought" in props,
        false,
        `${name} schema must omit thought by default for zero token cost`
      );
    }

    const defaultEnabledTools = createSkillExecutionTools({
      ...baseOptions,
      includeThoughtArgument: true,
    });
    for (const name of ["skill__execute", "skill__sequence"]) {
      const tool = defaultEnabledTools.find((entry) => entry.name === name);
      assert.ok(tool !== undefined, name);
      const props = tool.parameters.properties as Record<
        string,
        { readonly description?: string }
      >;
      assert.match(
        props.thought?.description ?? "",
        /<= 50 chars/,
        `${name} thought description should default to 50 chars`
      );
    }

    const enabledTools = createSkillExecutionTools({
      ...baseOptions,
      includeThoughtArgument: true,
      thoughtMaxChars: 100,
    });
    for (const name of ["skill__execute", "skill__sequence"]) {
      const tool = enabledTools.find((entry) => entry.name === name);
      assert.ok(tool !== undefined, name);
      const props = tool.parameters.properties as Record<
        string,
        { readonly description?: string }
      >;
      assert.ok("thought" in props, `${name} schema should expose thought`);
      assert.match(
        props.thought?.description ?? "",
        /<= 100 chars/,
        `${name} thought description should reflect configured thoughtMaxChars`
      );
      const required = tool.parameters.required as string[];
      assert.equal(required.includes("thought"), false, `${name} thought must be optional`);
      assert.deepEqual(validateToolParameterSchema(tool.parameters), [], `${name} schema valid`);
      // ToolDispatcher validation must never reject string, null, or malformed thought values.
      const baseArgs =
        name === "skill__execute"
          ? { skill: "sk_1", inputs: {} }
          : { steps: [{ id: "s1", skill: "sk_1", inputs: {} }] };
      for (const thought of ["short thought", "", null, 123]) {
        assert.deepEqual(
          validateToolArguments(tool.parameters, { ...baseArgs, thought }),
          [],
          `${name} must accept thought=${JSON.stringify(thought)}`
        );
      }
    }
  });
});

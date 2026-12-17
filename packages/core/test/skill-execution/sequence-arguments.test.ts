import assert from "node:assert/strict";
import test from "node:test";

import {
  readSkillSequenceArguments,
  readSkillStartArguments,
} from "@ludensagent/core/skill-execution/arguments.ts";
import { createSkillExecutionTools } from "@ludensagent/core/skill-execution/tools.ts";

const SKILL = {
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  contentHash: "sha256:a",
};

test("converts literals, objects, arrays and $from references", () => {
  const args = readSkillSequenceArguments({
    steps: [
      {
        id: "first",
        skill: SKILL,
        inputs: {
          target: "oak",
          options: { count: 2, flags: [true, null] },
        },
      },
      {
        id: "second",
        skill: SKILL,
        inputs: { target: { $from: { step: "first", path: "result.name" } } },
        when: { step: "first", path: "result.ok", cmp: "eq", value: true },
      },
    ],
    limits: { maxCalls: 3 },
  });
  assert.equal(args.steps.length, 2);
  assert.deepEqual(args.steps[0]?.inputs, {
    target: { type: "literal", value: "oak" },
    options: {
      type: "object",
      fields: {
        count: { type: "literal", value: 2 },
        flags: {
          type: "array",
          items: [
            { type: "literal", value: true },
            { type: "literal", value: null },
          ],
        },
      },
    },
  });
  assert.deepEqual(args.steps[1]?.inputs, {
    target: {
      type: "ref",
      source: "call",
      callId: "first",
      path: ["result", "name"],
    },
  });
  assert.deepEqual(args.steps[1]?.condition, {
    op: "compare",
    cmp: "eq",
    left: {
      type: "ref",
      source: "call",
      callId: "first",
      path: ["result", "ok"],
    },
    right: { type: "literal", value: true },
  });
  assert.deepEqual(args.limits, { maxCalls: 3 });
});

test("rejects malformed sequence payloads at the tool boundary", () => {
  const validStep = { id: "a", skill: SKILL, inputs: {} };
  const cases: Array<[string, Record<string, unknown>]> = [
    ["top-level field", { steps: [validStep], extra: 1 }],
    ["missing steps", {}],
    ["steps not an array", { steps: "x" }],
    ["step not an object", { steps: ["x"] }],
    ["too many steps", { steps: Array.from({ length: 17 }, (_, i) => ({ ...validStep, id: `s${i}` })) }],
    ["duplicate id", { steps: [validStep, validStep] }],
    ["invalid id", { steps: [{ ...validStep, id: "a/b" }] }],
    ["unknown step field", { steps: [{ ...validStep, mode: "x" }] }],
    ["bad skill ref", { steps: [{ ...validStep, skill: { namespace: "g" } }] }],
    ["inputs not an object", { steps: [{ ...validStep, inputs: 4 }] }],
    ["unknown when field", { steps: [{ ...validStep, when: { step: "a", path: "p", cmp: "eq", value: 1, x: 1 } }] }],
    ["missing comparison", { steps: [{ ...validStep, when: { step: "a", path: "p" } }] }],
    ["unknown limit", { steps: [validStep], limits: { maxTurns: 1 } }],
    ["limits not an object", { steps: [validStep], limits: 1 }],
    [
      "bad $from step",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: { target: { $from: { step: "../x", path: "p" } } },
          },
        ],
      },
    ],
    [
      "$from not an object",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: { target: { $from: "first" } },
          },
        ],
      },
    ],
    [
      "path not a string",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: { target: { $from: { step: "a", path: 1 } } },
          },
        ],
      },
    ],
    [
      "compare without value",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: {},
            when: { step: "a", path: "p", cmp: "eq" },
          },
        ],
      },
    ],
    [
      "$from extra field",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: {
              target: { $from: { step: "a", path: "p", extra: 1 } },
            },
          },
        ],
      },
    ],
    [
      "dangerous path segment",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: {
              target: { $from: { step: "a", path: "__proto__" } },
            },
          },
        ],
      },
    ],
    [
      "overlong path",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: {
              target: {
                $from: { step: "a", path: Array(17).fill("x").join(".") },
              },
            },
          },
        ],
      },
    ],
    [
      "$from with fields",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: { target: { $from: { step: "a", path: "p" }, extra: 1 } },
          },
        ],
      },
    ],
    [
      "bad path",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: { target: { $from: { step: "a", path: "a..b" } } },
          },
        ],
      },
    ],
    [
      "unknown comparison",
      {
        steps: [
          validStep,
          { id: "b", skill: SKILL, inputs: {}, when: { step: "a", path: "p", cmp: "like" } },
        ],
      },
    ],
    [
      "exists with value",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: {},
            when: { step: "a", path: "p", cmp: "exists", value: 1 },
          },
        ],
      },
    ],
    [
      "non-literal comparison value",
      {
        steps: [
          validStep,
          {
            id: "b",
            skill: SKILL,
            inputs: {},
            when: { step: "a", path: "p", cmp: "eq", value: { x: 1 } },
          },
        ],
      },
    ],
    ["invalid limits", { steps: [validStep], limits: { maxCalls: 0 } }],
  ];
  for (const [label, value] of cases) {
    assert.throws(
      () => readSkillSequenceArguments(value),
      /invalid_input|must|accepted|unique|identifier|path|literal|limit|combine|fields/i,
      label
    );
  }
});

test("defaults omitted inputs and step ids safely while surfacing targeted top-level and schema diagnostics", () => {
  const startNoInputs = readSkillStartArguments({ skill: SKILL });
  assert.deepEqual(startNoInputs.inputs, {});
  assert.throws(() => readSkillStartArguments({ skill: SKILL, inputs: null }), /inputs must be an object/);

  const autoIds = readSkillSequenceArguments({
    steps: [
      { skill: SKILL },
      { id: "step_1", skill: SKILL },
      { skill: SKILL, inputs: { dist: 2 } },
    ],
  });
  assert.deepEqual(
    autoIds.steps.map((step) => step.callId),
    ["step_2", "step_1", "step_3"]
  );
  assert.deepEqual(autoIds.steps[0]?.inputs, {});
  assert.deepEqual(autoIds.steps[1]?.inputs, {});
  assert.deepEqual(autoIds.steps[2]?.inputs, { dist: { type: "literal", value: 2 } });

  assert.throws(
    () => readSkillSequenceArguments({ steps: [{ skill: SKILL }], inputs: { a: 1 } }),
    /not accepted at the top level of skill__sequence; pass steps:/
  );
  assert.throws(
    () => readSkillSequenceArguments({ steps: [{ inputs: {} }] }),
    /steps\[0\]\.skill is required/
  );
  assert.throws(
    () => readSkillSequenceArguments({ steps: [{ id: "dup", skill: SKILL }, { id: "dup", skill: SKILL }] }),
    /steps\[1\]\.id must be a unique 1-64 char identifier/
  );

  // Verify tool JSON Schema matches runtime validator (no unsupported "truthy" cmp, inputs/id optional).
  const tools = createSkillExecutionTools({
    execution: {} as never,
    runtime: {} as never,
    materialStore: {} as never,
    adapter: {} as never,
    resolve: {} as never,
    environmentFor: async () => ({}) as never,
  });
  const executeTool = tools.find((tool) => tool.name === "skill__execute");
  const sequenceTool = tools.find((tool) => tool.name === "skill__sequence");
  assert.deepEqual(executeTool?.parameters?.required, ["skill"]);
  const stepSchema = (sequenceTool?.parameters?.properties as Record<string, Record<string, unknown>>)?.steps
    ?.items as Record<string, unknown>;
  assert.deepEqual(stepSchema?.required, ["skill"]);
  const cmpEnum = (
    ((stepSchema?.properties as Record<string, Record<string, unknown>>)?.when
      ?.properties as Record<string, Record<string, unknown>>)?.cmp
      ?.enum as readonly string[]
  );
  assert.ok(!cmpEnum.includes("truthy"), `unexpected truthy in cmp enum: ${cmpEnum.join(",")}`);
  assert.deepEqual(cmpEnum, ["eq", "neq", "gt", "gte", "lt", "lte", "exists"]);
});

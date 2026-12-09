import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_COGNITIVE_BUDGET,
  type CognitiveBudget,
  type CognitiveInitContext,
  type CognitiveModule,
  type CognitiveModuleDescriptor,
} from "@ludensagent/cognitive-resources/cognition";
import type { ResourceRef } from "@ludensagent/cognitive-resources/contracts";
import {
  createCognitiveAnalysisPort,
  type CognitiveEconomicCandidateInput,
  type CognitiveInputResolution,
  type ResolveCognitiveInputsRequest,
} from "@ludensagent/core/extensions/cognitive-analysis.ts";
import {
  COGNITIVE_TOOL_NAMES,
  createCognitiveTools,
} from "@ludensagent/core/extensions/cognitive-tools.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { createCognitiveLearningToolPackages } from "@ludensagent/core/tool-packages";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  RegisteredTool,
  ToolCallContext,
} from "@ludensagent/core/tools/types.ts";

const SCOPE = { type: "global" } as const;
const REF: ResourceRef = {
  providerId: "world:test",
  resourceType: "world-fact",
  resourceId: "fact-1",
  revision: "rev-1",
};

function descriptor(id: string): CognitiveModuleDescriptor {
  return { id, version: "1.0.0", purposes: ["project"] };
}

function module(
  id: string,
  state: unknown,
  seen: { initialized?: CognitiveInitContext; states: unknown[] },
): CognitiveModule {
  return {
    descriptor: descriptor(id),
    async initialize(context) {
      seen.initialized = context;
    },
    async contributeContext(request) {
      seen.states.push(state);
      return {
        summary: `${id}:${request.topic}:${JSON.stringify(state)}`,
        findings: [],
        references: [],
      };
    },
    async evaluate() {
      seen.states.push(state);
      return {
        status: "complete",
        summary: `${id} evaluated`,
        findings: [],
        references: [],
        confidence: { kind: "unknown" },
      };
    },
    async dispose() {},
  };
}

function resolution(states: Record<string, unknown>): CognitiveInputResolution {
  return {
    states: new Map(Object.entries(states)),
    retrievedRefs: [REF],
    diagnostics: {
      completeness: "complete",
      failedProviderIds: [],
      notQueriedProviderIds: [],
      truncated: false,
      issues: [],
    },
  };
}

function toolContext(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    sessionId: "ses_test",
    turnId: "turn_test",
    runId: "run_test",
    toolCallId: "call_test",
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function invokeTool(
  tools: readonly RegisteredTool[],
  name: string,
  args: Record<string, unknown>,
  context = toolContext(),
) {
  const tool = tools.find((entry) => entry.name === name);
  assert.ok(tool !== undefined);
  return tool.handler(args, context);
}

test("analysis instantiates only explicitly selected modules", async () => {
  const seenA = { states: [] as unknown[] };
  const seenB = { states: [] as unknown[] };
  const resolved: Array<readonly string[]> = [];
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      [
        "a",
        (state: unknown) => module("a", state, seenA),
      ],
      [
        "b",
        (state: unknown) => module("b", state, seenB),
      ],
    ]),
    resolveInputs: async (request) => {
      resolved.push(request.moduleIds);
      assert.deepEqual(request.refs, [REF]);
      return resolution({ a: { value: 1 } });
    },
    clock: () => 1_000,
  });

  const result = await port.analyze({
    operation: "context",
    moduleIds: ["a"],
    inputRefs: [REF],
    topic: "cost",
  });
  assert.equal(result.operation, "context");
  assert.equal(result.status, "complete");
  assert.deepEqual(result.moduleIds, ["a"]);
  assert.deepEqual(resolved, [["a"]]);
  assert.equal(result.result.modules.length, 1);
  assert.equal(result.result.modules[0]?.moduleId, "a");
  assert.deepEqual(seenA.states, [{ value: 1 }]);
  assert.deepEqual(seenB.states, []);
});

test("analysis evaluates an explicit project subject with exact refs", async () => {
  const seen = { states: [] as unknown[] };
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["economics", (state: unknown) => module("economics", state, seen)],
    ]),
    resolveInputs: async () =>
      resolution({ economics: { snapshots: [] } }),
    clock: () => 1_000,
  });
  const result = await port.analyze({
    operation: "evaluate",
    moduleIds: ["economics"],
    inputRefs: [REF],
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(result.operation, "evaluate");
  assert.equal(result.status, "complete");
  assert.deepEqual(result.inputRefs, [REF]);
  assert.equal(result.result.modules[0]?.status, "ok");
});

test("unknown selected module reports unsupported and is never invented", async () => {
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map(),
    resolveInputs: async () => resolution({}),
  });
  await assert.rejects(
    port.analyze({
      operation: "context",
      moduleIds: ["missing"],
      inputRefs: [],
      topic: "cost",
    }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "unsupported_operation",
  );
});

test("budget is narrowed to the trusted ceiling", async () => {
  const seen = { states: [] as unknown[], initialized: undefined as CognitiveInitContext | undefined };
  const ceiling: CognitiveBudget = {
    ...DEFAULT_COGNITIVE_BUDGET,
    maxAnalysisMs: 1_000,
    maxCandidates: 4,
  };
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    budget: ceiling,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, seen)],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
    clock: () => 1_000,
  });
  await port.analyze({
    operation: "context",
    moduleIds: ["a"],
    inputRefs: [],
    topic: "cost",
    budget: { ...DEFAULT_COGNITIVE_BUDGET, maxAnalysisMs: 600_000, maxCandidates: 64 },
  });
  assert.equal(seen.initialized?.budget.maxAnalysisMs, 1_000);
  assert.equal(seen.initialized?.budget.maxCandidates, 4);
});

test("tool applies the final response byte bound and session binding", async () => {
  const seen = { states: [] as unknown[] };
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, seen)],
    ]),
    resolveInputs: async () => resolution({ a: { payload: "x".repeat(2_000) } }),
    clock: () => 1_000,
  });
  const tools = createCognitiveTools({
    port,
    maxResponseBytes: 100,
    sessionId: "ses_test",
  });
  const args = {
    operation: "context",
    moduleIds: ["a"],
    inputRefs: [],
    topic: "cost",
  };
  const bounded = await invokeTool(
    tools,
    COGNITIVE_TOOL_NAMES.analyze,
    args,
  );
  assert.equal(bounded.status, "failed");
  assert.equal(bounded.metadata?.errorCode, "response_budget_exceeded");

  const denied = await invokeTool(
    tools,
    COGNITIVE_TOOL_NAMES.analyze,
    args,
    toolContext({ sessionId: "ses_other" }),
  );
  assert.equal(denied.status, "failed");
  assert.equal(denied.metadata?.errorCode, "cognitive_access_denied");

  const invalid = await invokeTool(
    tools,
    COGNITIVE_TOOL_NAMES.analyze,
    { operation: "context", moduleIds: [], inputRefs: [] },
  );
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.metadata?.errorCode, "invalid_arguments");
});

test("analysis exposes selected and retrieved refs and never infers injected context", async () => {
  const seen = { states: [] as unknown[] };
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, seen)],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
    clock: () => 1_000,
  });
  const result = await port.analyze({
    operation: "context",
    moduleIds: ["a"],
    inputRefs: [REF],
    topic: "cost",
  });
  assert.deepEqual(result.trace.selectedModuleIds, ["a"]);
  assert.deepEqual(result.trace.selectedRefs, [REF]);
  assert.deepEqual(result.trace.retrievedRefs, [REF]);
});

test("analysis rejects an already-aborted signal and a resolver-side cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map(),
    resolveInputs: async () => resolution({}),
  });
  await assert.rejects(
    port.analyze({
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [],
      topic: "cost",
      signal: controller.signal,
    }),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "cancelled",
  );

  const aborting = new AbortController();
  const cancelling = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => {
      aborting.abort();
      return resolution({ a: {} });
    },
  });
  await assert.rejects(
    cancelling.analyze({
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [],
      topic: "cost",
      signal: aborting.signal,
    }),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "cancelled",
  );
});

test("analysis validates evaluate subjects and budget shapes", async () => {
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
  });
  const tools = createCognitiveTools({ port });
  const registry = createToolRegistry();
  for (const tool of tools) registry.register(tool);
  const dispatcher = createToolDispatcher({ registry });
  const hint = /"subject"\s*:\s*\{\s*"kind"\s*:\s*"project",\s*"projectId"\s*:\s*"[^"]+"\s*\}/;
  for (const [label, subject] of [
    ["missing", undefined],
    ["string", "project-1"],
    ["missing kind", { projectId: "p" }],
    ["wrong kind", { kind: "plan", projectId: "p" }],
    ["missing id", { kind: "project" }],
    ["numeric id", { kind: "project", projectId: 42 }],
    ["blank id", { kind: "project", projectId: "  " }],
  ] as const) {
    const request = { operation: "evaluate" as const, moduleIds: ["a"], inputRefs: [], subject: subject as never };
    await assert.rejects(
      port.analyze(request),
      (error) => error instanceof ExtensionError && error.code === "invalid_input" && hint.test(error.message),
      label,
    );
    const result = await invokeTool(tools, COGNITIVE_TOOL_NAMES.analyze, request);
    assert.equal(result.status, "failed", label);
    assert.match(result.content, hint, label);
    const [dispatched] = await dispatcher.dispatch(
      [{ id: "call_test", name: COGNITIVE_TOOL_NAMES.analyze, arguments: request }],
      toolContext(),
    );
    assert.equal(dispatched?.status, "failed", label);
    assert.match(dispatched.content, hint, label);
  }
  const narrowed = await port.analyze({
    operation: "context",
    moduleIds: ["a"],
    inputRefs: [],
    topic: "cost",
    budget: { maxDepth: 1 } as never,
  });
  assert.equal(narrowed.status, "complete");
  await assert.rejects(
    port.analyze({
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [],
      topic: "cost",
      budget: { maxDepth: -1 } as never,
    }),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "invalid_input",
  );
});

test("unanchored input refs are rejected before resolution", async () => {
  let resolved = 0;
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => {
      resolved += 1;
      return resolution({ a: {} });
    },
  });
  await assert.rejects(
    port.analyze({
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [
        {
          providerId: "world:test",
          resourceType: "world-fact",
          resourceId: "fact-1",
        },
      ],
      topic: "cost",
    }),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "invalid_input",
  );
  assert.equal(resolved, 0);

  const tools = createCognitiveTools({ port });
  const result = await invokeTool(
    tools,
    COGNITIVE_TOOL_NAMES.analyze,
    {
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [
        {
          providerId: "world:test",
          resourceType: "world-fact",
          resourceId: "fact-1",
        },
      ],
      topic: "cost",
    },
  );
  assert.equal(result.status, "failed");
  assert.equal(result.metadata?.errorCode, "invalid_arguments");
});

test("a partially configured selection invokes only configured modules", async () => {
  const seen = { states: [] as unknown[] };
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, seen)],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
    clock: () => 1_000,
  });
  const result = await port.analyze({
    operation: "context",
    moduleIds: ["a", "missing"],
    inputRefs: [REF],
    topic: "cost",
  });
  assert.equal(result.status, "partial");
  assert.deepEqual(result.trace.requestedModuleIds, ["a", "missing"]);
  assert.deepEqual(result.trace.selectedModuleIds, ["a"]);
  assert.deepEqual(result.diagnostics.notQueriedProviderIds, ["missing"]);
  assert.equal(result.result.modules.length, 1);
});

test("tool accepts evaluate subjects, partial budgets and anchored refs", async () => {
  const seen = { states: [] as unknown[] };
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, seen)],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
    clock: () => 1_000,
  });
  const tools = createCognitiveTools({ port });
  const result = await invokeTool(
    tools,
    COGNITIVE_TOOL_NAMES.analyze,
    {
      operation: "evaluate",
      moduleIds: ["a"],
      inputRefs: [REF],
      subject: { kind: "project", projectId: "project-1" },
      budget: { maxDepth: 1, maxResultBytes: 1_024 },
    },
  );
  assert.equal(result.status, "completed", result.content);
});

test("the economic analysis schema describes stock targets and candidate details", () => {
  const tools = createCognitiveTools({ port: { scope: SCOPE, analyze: () => assert.fail("schema inspection invoked analysis") } });
  const analyze = tools.find(tool => tool.name === COGNITIVE_TOOL_NAMES.analyze)!;
  const fields = analyze.parameters.properties as Record<string, unknown>;
  assert.match(analyze.description, /perAttemptResources\?/);
  assert.match(analyze.description, /perAttemptTime\?/);
  const string = { type: "string" };
  const number = { type: "number" };
  const strings = { type: "array", maxItems: 16, items: string };
  const resources = { type: "array", maxItems: 16, items: {
    type: "object", required: ["resourceId"], additionalProperties: false,
    properties: { resourceId: string, amount: number, unit: string, note: string },
  } };
  const time = { oneOf: [
    { type: "object", required: ["status", "value", "unit"], additionalProperties: false,
      properties: { status: { type: "string", enum: ["known"] }, value: number, unit: string } },
    { type: "object", required: ["status"], additionalProperties: false,
      properties: { status: { type: "string", enum: ["unknown"] }, reason: string } },
  ] };
  for (const [name, expected] of [
    ["stockTargets", {
      type: "array", maxItems: 16, items: {
        type: "object", required: ["resourceId", "reserve"], additionalProperties: false,
        properties: { id: string, resourceId: string, reserve: number, protected: number, unit: string, note: string },
      },
    }],
    ["candidates", {
      type: "array", maxItems: 8, items: {
        type: "object", required: ["id", "label"], additionalProperties: false,
        properties: {
          id: string, label: string, durability: string,
          resources, time, perAttemptResources: resources, perAttemptTime: time,
          space: { type: "object", required: ["value", "unit"], additionalProperties: false,
            properties: { value: number, unit: string } },
          risks: strings, benefits: strings, displaces: strings, assumptions: strings, unknowns: strings,
        },
      },
    }],
  ] as const) {
    assert.deepEqual(fields[name], expected, name);
  }
});

test("the live economics tool forwards only the stock targets and alternatives in this call", async () => {
  const resolved: ResolveCognitiveInputsRequest[] = [];
  const tools = createCognitiveTools({ port: createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([["economics", (state) => module("economics", state, { states: [] })]]),
    resolveInputs: async (request) => {
      resolved.push(request);
      return resolution({ economics: {} });
    },
  }) });
  const stockTargets = [{ resourceId: "fiber", reserve: 5, protected: 1, unit: "count", note: "trial" }];
  const candidates = [
    { id: "a", label: "First", time: { status: "unknown", reason: "unmeasured" },
      perAttemptResources: [], perAttemptTime: { status: "unknown", reason: "not timed" } },
    { id: "c", label: "Unmeasured", time: { status: "unknown" } },
    {
      id: "b", label: "Second", resources: [{ resourceId: "fiber", amount: 0, unit: "count", note: "estimate" }],
      perAttemptResources: [{ resourceId: "fiber", amount: 0, unit: "count", note: "reused" }, { resourceId: "supply" }],
      perAttemptTime: { status: "known", value: 0.25, unit: "hours" },
      time: { status: "known", value: 2.5, unit: "hours" }, durability: "wear",
      space: { value: 1, unit: "slot" }, risks: ["delay"], benefits: ["reuse"],
      displaces: ["a"], assumptions: ["access"], unknowns: ["loss"],
    },
  ] satisfies CognitiveEconomicCandidateInput[];
  const base = { operation: "context", moduleIds: ["economics"], inputRefs: [] };
  const guide = createCognitiveLearningToolPackages()[0]!.manifest.quickGuide;
  for (const name of ["stockTargets", "candidates", "economics", "environment", "inputRefs"]) {
    assert.ok(guide.includes(name), `${name} is missing from the model's quick guide`);
  }
  for (const inputs of [{ stockTargets, candidates }, {}]) {
    const result = await invokeTool(tools, COGNITIVE_TOOL_NAMES.analyze, { ...base, ...inputs });
    assert.equal(result.status, "completed", result.content);
  }
  assert.deepEqual(resolved.map(({ stockTargets, candidates }) => [stockTargets, candidates]), [
    [stockTargets, candidates], [undefined, undefined],
  ]);
});

test("tool rejects malformed arguments without invoking the port", async () => {
  let invoked = 0;
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => {
      invoked += 1;
      return resolution({ a: {} });
    },
  });
  const tools = createCognitiveTools({ port });
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ operation: "shell", moduleIds: ["a"] }, "invalid_arguments"],
    [{ operation: "context", moduleIds: [] }, "invalid_arguments"],
    [{ operation: "context", moduleIds: ["  "] }, "invalid_arguments"],
    [
      {
        operation: "context",
        moduleIds: ["a"],
        topic: "cost",
        subject: { kind: "plan", projectId: "p" },
      },
      "invalid_arguments",
    ],
    [
      {
        operation: "context",
        moduleIds: ["a"],
        topic: "cost",
        budget: { maxDepth: -1 },
      },
      "invalid_arguments",
    ],
    [
      {
        operation: "context",
        moduleIds: ["a"],
        topic: "cost",
        budget: { unknown: 1 },
      },
      "invalid_arguments",
    ],
    [
      {
        operation: "context",
        moduleIds: ["a"],
        topic: "cost",
        inputRefs: [{ ...REF, extra: 1 }],
      },
      "invalid_arguments",
    ],
    [
      {
        operation: "context",
        moduleIds: ["a"],
        topic: "cost",
        inputRefs: [{ ...REF, revision: 7 }],
      },
      "invalid_arguments",
    ],
  ];
  for (const [args, code] of cases) {
    const result = await invokeTool(tools, COGNITIVE_TOOL_NAMES.analyze, args);
    assert.equal(result.status, "failed");
    assert.equal(result.metadata?.errorCode, code);
  }
  assert.equal(invoked, 0);
});

test("invalid economic inputs are rejected at their field before resolving any holdings", async () => {
  const tools = createCognitiveTools({ port: { scope: SCOPE, analyze: () => assert.fail("invalid input reached the port") } });
  const target = { resourceId: "fiber", reserve: 0 };
  const candidate = { id: "a", label: "One" };
  const cases: [string, Record<string, unknown>][] = [
    ["typo", { stockTarget: [target] }],
    ["target list", { stockTargets: null }],
    ["target limit", { stockTargets: Array(17).fill(target) }],
    ["target shape", { stockTargets: ["fiber"] }],
    ["target id", { stockTargets: [{ ...target, id: " " }] }],
    ["target resource", { stockTargets: [{ resourceId: "", reserve: 2 }] }],
    ["target reserve", { stockTargets: [{ ...target, reserve: -1 }] }],
    ["target protected", { stockTargets: [{ ...target, protected: Infinity }] }],
    ["target unit", { stockTargets: [{ ...target, unit: "" }] }],
    ["target unknown key", { stockTargets: [{ ...target, amount: 4 }] }],
    ["duplicate target resource", { stockTargets: [target, { ...target, id: "other" }] }],
    ["duplicate effective target id", { stockTargets: [target, { ...target, resourceId: "other", id: "fiber" }] }],
    ["candidate limit", { candidates: Array(9).fill(candidate) }],
    ["candidate ids", { candidates: [candidate, candidate] }],
    ["candidate id", { candidates: [{ ...candidate, id: "" }] }],
    ["candidate label", { candidates: [{ ...candidate, label: 7 }] }],
    ["candidate unknown key", { candidates: [{ ...candidate, selected: true }] }],
    ["resource list", { candidates: [{ ...candidate, resources: Array(17).fill({ resourceId: "fiber" }) }] }],
    ["resource id", { candidates: [{ ...candidate, resources: [{ resourceId: " " }] }] }],
    ["resource amount", { candidates: [{ ...candidate, resources: [{ resourceId: "x", amount: NaN }] }] }],
    ["resource unknown key", { candidates: [{ ...candidate, resources: [{ resourceId: "x", price: 5 }] }] }],
    ["repeated cost", { candidates: [{ ...candidate, resources: [{ resourceId: "x" }, { resourceId: "x" }] }] }],
    ["time status", { candidates: [{ ...candidate, time: { status: "estimated" } }] }],
    ["time shape", { candidates: [{ ...candidate, time: null }] }],
    ["known time missing quantity", { candidates: [{ ...candidate, time: { status: "known" } }] }],
    ["known time missing unit", { candidates: [{ ...candidate, time: { status: "known", value: 1 } }] }],
    ["known time missing value", { candidates: [{ ...candidate, time: { status: "known", unit: "s" } }] }],
    ["known time with reason", { candidates: [{ ...candidate, time: { status: "known", value: 1, unit: "s", reason: "x" } }] }],
    ["unknown time with value", { candidates: [{ ...candidate, time: { status: "unknown", value: 0 } }] }],
    ["space unit", { candidates: [{ ...candidate, space: { value: 3 } }] }],
    ["space extra key", { candidates: [{ ...candidate, space: { value: 3, unit: "slot", x: 0 } }] }],
    ["nested list limit", { candidates: [{ ...candidate, risks: Array(17).fill("delay") }] }],
    ["nested list entry", { candidates: [{ ...candidate, benefits: [null] }] }],
  ];
  for (const [label, inputs] of cases) {
    const result = await invokeTool(tools, COGNITIVE_TOOL_NAMES.analyze, {
      operation: "context", moduleIds: ["economics"], topic: "alternatives", ...inputs,
    });
    assert.equal(result.metadata?.errorCode, "invalid_arguments", `${label}: ${result.content}`);
  }
});

test("invalid recurring candidate costs identify the offending field before analysis", async () => {
  const tools = createCognitiveTools({ port: { scope: SCOPE, analyze: () => assert.fail("invalid costs reached analysis") } });
  const resource = { resourceId: "supply" };
  const knownTime = { status: "known", value: 2, unit: "minutes" };
  for (const [label, costs, diagnostic] of [
    ["duplicate resource", { perAttemptResources: [resource, { ...resource, unit: "kg" }] }, "perAttemptResources must use unique ids"],
    ["too many resources", { perAttemptResources: Array(17).fill(resource) }, "perAttemptResources must be an array with at most 16 entries"],
    ["negative resource cost", { perAttemptResources: [{ ...resource, amount: -1 }] }, "perAttemptResources[0].amount must be a finite"],
    ["nonfinite resource cost", { perAttemptResources: [{ ...resource, amount: NaN }] }, "perAttemptResources[0].amount must be a finite"],
    ["extra resource field", { perAttemptResources: [{ ...resource, price: 2 }] }, "perAttemptResources[0].price is not supported"],
    ["nonfinite time", { perAttemptTime: { ...knownTime, value: Infinity } }, "perAttemptTime.value must be a finite"],
    ["missing time unit", { perAttemptTime: { status: "known", value: 0 } }, "perAttemptTime.unit must contain nonblank text"],
    ["unknown time with quantity", { perAttemptTime: { status: "unknown", value: 0 } }, "perAttemptTime.value is not supported"],
    ["extra time field", { perAttemptTime: { ...knownTime, score: 1 } }, "perAttemptTime.score is not supported"],
  ] as const) {
    const result = await invokeTool(tools, COGNITIVE_TOOL_NAMES.analyze, {
      operation: "context", moduleIds: ["economics"], candidates: [{ id: "option", label: "Option", ...costs }],
    });
    assert.equal(result.status, "failed", label);
    assert.equal(result.metadata?.errorCode, "invalid_arguments", label);
    assert.ok(result.content.includes(`candidates[0].${diagnostic}`), `${label}: ${result.content}`);
  }
});

test("invalid stock target quantities identify the supported reserve field through the dispatcher", async () => {
  const tools = createCognitiveTools({ port: { scope: SCOPE, analyze: () => assert.fail("invalid input reached analysis") } });
  const registry = createToolRegistry();
  tools.forEach(tool => registry.register(tool));
  const dispatcher = createToolDispatcher({ registry });
  for (const [key, hint] of [
    ["quantity", ' (use "reserve" for target quantity)'],
    ["amount", ' (use "reserve" for target quantity)'],
    ["size", ""],
  ]) {
    const args = { operation: "context", moduleIds: ["economics"], stockTargets: [
      { resourceId: "fiber", reserve: 1 }, { resourceId: "spool", [key]: 5 },
    ] };
    const [result] = await dispatcher.dispatch([{ id: "call_test", name: COGNITIVE_TOOL_NAMES.analyze, arguments: args }], toolContext());
    assert.equal(result.status, "failed", key);
    assert.equal(result.metadata?.errorCode, "invalid_arguments", key);
    assert.ok(result.content.endsWith(`stockTargets[1].${key} is not supported${hint}`), result.content);
  }
});

test("economic input resolution preserves provider failure, cancellation and timeout without invoking gameplay", async () => {
  for (const [mode, errorCode] of [
    ["failure", "provider_unavailable"], ["cancel", "cancelled"], ["timeout", "provider_timeout"],
  ] as const) {
    const caller = new AbortController();
    const tools = createCognitiveTools({ port: createCognitiveAnalysisPort({
      scope: SCOPE,
      budget: { ...DEFAULT_COGNITIVE_BUDGET, maxAnalysisMs: 25 },
      moduleFactories: new Map([["economics", () => assert.fail("module ran with unresolved inputs")]]),
      resolveInputs: async ({ signal, stockTargets }) => {
        assert.equal(stockTargets?.[0]?.resourceId, "supply", mode);
        if (mode === "cancel") caller.abort();
        if (mode === "timeout") await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        throw new ExtensionError("provider_unavailable", "World holdings unavailable");
      },
    }) });
    const result = await invokeTool(tools, COGNITIVE_TOOL_NAMES.analyze, {
      operation: "context", moduleIds: ["economics"], inputRefs: [], stockTargets: [{ resourceId: "supply", reserve: 2 }],
    }, toolContext({ signal: caller.signal }));
    assert.equal(result.metadata?.errorCode, errorCode, mode);
    assert.equal(result.status, mode === "cancel" ? "cancelled" : "failed", mode);
  }
});

test("port guard rails reject invalid selections and missing context", async () => {
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
  });
  const invalidRequests = [
    { operation: "context", moduleIds: [], inputRefs: [], topic: "cost" },
    {
      operation: "context",
      moduleIds: ["a", "a"],
      inputRefs: [],
      topic: "cost",
    },
    {
      operation: "context",
      moduleIds: ["a", "b", "c", "d", "e"],
      inputRefs: [],
      topic: "cost",
    },
    {
      operation: "context",
      moduleIds: ["a"],
      inputRefs: Array.from({ length: 33 }, (_, index) => ({
        ...REF,
        resourceId: `fact-${index}`,
      })),
      topic: "cost",
    },
    { operation: "context", moduleIds: ["a"], inputRefs: [] },
  ] as const;
  for (const request of invalidRequests) {
    await assert.rejects(
      port.analyze(request as never),
      (error: unknown) =>
        error instanceof ExtensionError && error.code === "invalid_input",
    );
  }
});

test("tool rejects non-object budgets and refs containers", async () => {
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
  });
  const tools = createCognitiveTools({ port });
  for (const args of [
    {
      operation: "context",
      moduleIds: ["a"],
      topic: "cost",
      budget: "large",
    },
    {
      operation: "context",
      moduleIds: ["a"],
      topic: "cost",
      inputRefs: "none",
    },
    {
      operation: "context",
      moduleIds: ["a"],
      topic: "cost",
      inputRefs: [7],
    },
  ]) {
    const result = await invokeTool(
      tools,
      COGNITIVE_TOOL_NAMES.analyze,
      args as Record<string, unknown>,
    );
    assert.equal(result.status, "failed");
    assert.equal(result.metadata?.errorCode, "invalid_arguments");
  }
});

test("a session-scoped analysis port requires its own session binding", async () => {
  const sessionPort = createCognitiveAnalysisPort({
    scope: { type: "session", sessionId: "ses_a" },
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => resolution({ a: {} }),
  });
  assert.throws(
    () => createCognitiveTools({ port: sessionPort }),
    /requires a bound sessionId/,
  );
  assert.throws(
    () =>
      createCognitiveTools({ port: sessionPort, sessionId: "ses_b" }),
    /does not match the trusted session scope/,
  );
  const tools = createCognitiveTools({
    port: sessionPort,
    sessionId: "ses_a",
  });
  const denied = await invokeTool(
    tools,
    COGNITIVE_TOOL_NAMES.analyze,
    {
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [REF],
      topic: "cost",
    },
    toolContext({ sessionId: "ses_b" }),
  );
  assert.equal(denied.status, "failed");
  assert.equal(denied.metadata?.errorCode, "cognitive_access_denied");
});

test("input resolution consumes the analysis budget", async () => {
  let now = 1_000;
  const seen = {
    states: [] as unknown[],
    initialized: undefined as CognitiveInitContext | undefined,
  };
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    budget: { ...DEFAULT_COGNITIVE_BUDGET, maxAnalysisMs: 1_000 },
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, seen)],
    ]),
    resolveInputs: async () => {
      now += 600;
      return resolution({ a: {} });
    },
    clock: () => now,
  });
  const result = await port.analyze({
    operation: "context",
    moduleIds: ["a"],
    inputRefs: [REF],
    topic: "cost",
  });
  assert.equal(result.status, "complete");
  assert.equal(seen.initialized?.budget.maxAnalysisMs, 400);
});

test("a slow resolver is aborted by the analysis budget", async () => {
  let factories = 0;
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    budget: { ...DEFAULT_COGNITIVE_BUDGET, maxAnalysisMs: 20 },
    moduleFactories: new Map([
      [
        "a",
        (state: unknown) => {
          factories += 1;
          return module("a", state, { states: [] });
        },
      ],
    ]),
    resolveInputs: async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return resolution({ a: {} });
    },
    clock: () => Date.now(),
  });
  await assert.rejects(
    port.analyze({
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [REF],
      topic: "cost",
    }),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "provider_timeout",
  );
  assert.equal(factories, 0);
});

test("a zero analysis budget performs no resolution", async () => {
  let resolved = 0;
  const port = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["a", (state: unknown) => module("a", state, { states: [] })],
    ]),
    resolveInputs: async () => {
      resolved += 1;
      return resolution({ a: {} });
    },
  });
  await assert.rejects(
    port.analyze({
      operation: "context",
      moduleIds: ["a"],
      inputRefs: [],
      topic: "cost",
      budget: { ...DEFAULT_COGNITIVE_BUDGET, maxAnalysisMs: 0 },
    }),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "provider_timeout",
  );
  assert.equal(resolved, 0);
});

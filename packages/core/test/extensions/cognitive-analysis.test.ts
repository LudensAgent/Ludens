import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_COGNITIVE_BUDGET,
  type CognitiveBudget,
  type CognitiveInitContext,
  type CognitiveModule,
  type CognitiveModuleDescriptor,
} from "@ludens/cognitive-resources/cognition";
import type { ResourceRef } from "@ludens/cognitive-resources/contracts";
import {
  createCognitiveAnalysisPort,
  type CognitiveInputResolution,
} from "@ludens/core/extensions/cognitive-analysis.ts";
import {
  COGNITIVE_TOOL_NAMES,
  createCognitiveTools,
} from "@ludens/core/extensions/cognitive-tools.ts";
import { ExtensionError } from "@ludens/core/extensions/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
} from "@ludens/core/tools/types.ts";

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
  await assert.rejects(
    port.analyze({
      operation: "evaluate",
      moduleIds: ["a"],
      inputRefs: [],
    }),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "invalid_input",
  );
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

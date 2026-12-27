import assert from "node:assert/strict";
import test from "node:test";

import type {
  SkillCondition,
  SkillIrDocument,
  SkillIrNode,
  SkillValueExpression,
} from "@ludensagent/capabilities/ir/types";
import {
  SEQUENCE_NAMESPACE,
  type FixedExecutionDescription,
  type FixedExecutionNode,
} from "@ludensagent/capabilities/resolution/fixed-description";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type {
  CallOutput,
  ExecutionMaterial,
  ExecutionMaterialStore,
  SkillExecutionRuntime,
  SkillExecutionStartOutcome,
} from "@ludensagent/execution";
import {
  interpretSkillIr,
  remainingUntriedPaths,
} from "@ludensagent/execution/interpreter";
import {
  BASE_REF,
  DERIVED_REF,
  IMPLEMENTATION,
  allowAllGrants,
  completedResult,
  createFakeAdapter,
  environment,
  fixedDescription,
  irFixedDescription,
  NESTED_CHILD_REF,
  nestedIrFixedDescription,
  sealDescription,
  waitForStatus,
} from "./helpers.ts";
import type { FakeAdapterOptions } from "./helpers.ts";

const SESSION = "session-1";
const ORIGIN = {
  sessionId: SESSION,
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
} as const;

function literal(value: string | number | boolean | null): SkillValueExpression {
  return { type: "literal", value };
}

function inputRef(...path: string[]): SkillValueExpression {
  return { type: "ref", source: "input", path };
}

function itemRef(...path: string[]): SkillValueExpression {
  return { type: "ref", source: "item", path };
}

function callRef(callId: string, ...path: string[]): SkillValueExpression {
  return { type: "ref", source: "call", callId, path };
}

function call(
  callId: string,
  inputs: Readonly<Record<string, SkillValueExpression>> = {},
): SkillIrNode {
  return { type: "call", callId, target: BASE_REF, inputs };
}

function sequence(...steps: SkillIrNode[]): SkillIrNode {
  return { type: "sequence", steps };
}

function document(
  root: SkillIrNode,
  outputs: Readonly<Record<string, SkillValueExpression>> = {},
): SkillIrDocument {
  return { format: "ludens.skill-ir", schemaVersion: 1, root, outputs };
}

interface ExecuteOptions {
  readonly adapterOptions?: FakeAdapterOptions;
  readonly inputs?: unknown;
  readonly maxCalls?: number;
  readonly maxLoopIterations?: number;
  readonly signal?: AbortSignal;
  readonly description?: FixedExecutionDescription;
}

async function executeDerived(
  ir: SkillIrDocument,
  options: ExecuteOptions = {},
): Promise<{
  readonly runtime: SkillExecutionRuntime;
  readonly store: ReturnType<typeof createInMemoryExecutionMaterialStore>;
  readonly executionId: string;
  readonly outcome: SkillExecutionStartOutcome;
  readonly adapter: ReturnType<typeof createFakeAdapter>;
}> {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter(options.adapterOptions);
  const description =
    options.description ??
    irFixedDescription(ir, [BASE_REF], {
      ...(options.maxCalls === undefined
        ? {}
        : { maxCalls: options.maxCalls }),
      ...(options.maxLoopIterations === undefined
        ? {}
        : { maxLoopIterations: options.maxLoopIterations }),
      ...(options.inputs === undefined ? {} : { inputs: options.inputs }),
    });
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:interpreter",
  });
  const material = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  await store.create(material);
  const executionId = "exec-interpreter";
  const outcome = await runtime.start(
    {
      executionId,
      materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    },
    options.signal,
  );
  return { runtime, store, executionId, outcome, adapter };
}

test("sequence executes pinned calls in order and assembles root outputs", async () => {
  const ir = document(
    sequence(call("c1"), call("c2")),
    {
      value: callRef("c1", "gathered"),
      nested: {
        type: "object",
        fields: { count: callRef("c2", "gathered") },
      },
      list: { type: "array", items: [literal(1), literal("two")] },
    },
  );
  const { runtime, store, executionId } = await executeDerived(ir, {
    adapterOptions: {
      result: {
        ...completedResult("op"),
        output: { gathered: 2 },
      },
    },
  });
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.deepEqual(material?.report.output, {
    value: 2,
    nested: { count: 2 },
    list: [1, "two"],
  });
  assert.equal(material?.report.calls.length, 2);
  assert.deepEqual(
    material?.report.calls.map((entry) => entry.path),
    ["root/steps[0]", "root/steps[1]"],
  );
  await runtime.shutdown();
});

test("a completed call without an output value still completes the node", async () => {
  const { runtime, store, executionId } = await executeDerived(document(call("c1")), {
    adapterOptions: {
      result: {
        operationId: "op",
        status: "completed",
        summary: "completed without output",
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      },
    },
  });
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.deepEqual(material?.report.output, {});
  assert.equal(material?.report.calls.length, 1);
  await runtime.shutdown();
});

test("the interpreter itself rejects forged nodes and missing call targets", async () => {
  const hooks = {
    async accountCall() {
      return undefined;
    },
    async accountLoopIteration() {
      return undefined;
    },
    loopIterationCompleted() {
      return false;
    },
    async recordLoopIteration() {
      return undefined;
    },
    async checkpoint() {
      return undefined;
    },
    async nodeEntered() {
      return undefined;
    },
    checkCancelled() {
      return undefined;
    },
    memoized() {
      return undefined;
    },
    async callBase() {
      throw new Error("callBase must not be reached");
    },
    async recordDerivedCall() {
      return undefined;
    },
  };
  const forged = await interpretSkillIr(
    { nodes: new Map(), hooks },
    {
      format: "ludens.skill-ir",
      schemaVersion: 1,
      root: { type: "eval" },
      outputs: {},
    } as unknown as SkillIrDocument,
    {},
    "root",
    0,
  );
  assert.equal(forged.outcome.status, "failed");
  if (forged.outcome.status === "failed") {
    assert.equal(forged.outcome.code, "unsupported_schema");
  }

  const missingTarget = await interpretSkillIr(
    { nodes: new Map(), hooks },
    document(call("c1")),
    {},
    "root",
    0,
  );
  assert.equal(missingTarget.outcome.status, "failed");
  if (missingTarget.outcome.status === "failed") {
    assert.equal(missingTarget.outcome.code, "invalid_description");
  }
});

test("an unsupported IR node is rejected at admission", () => {
  const forged = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: { type: "eval", code: "doSomething" },
    outputs: {},
  } as unknown as SkillIrDocument;
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:forged-node",
  });
  const adapter = createFakeAdapter();
  assert.throws(
    () =>
      createExecutionMaterial({
        materialRef,
        sessionId: SESSION,
        origin: ORIGIN,
        description: irFixedDescription(forged),
        binding: adapter.port.binding,
        environment: environment(),
        clock: () => 1_000,
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "unsupported_schema",
  );
});

test("a failed step stops later steps and reports untried paths", async () => {
  let calls = 0;
  const ir = document(sequence(call("c1"), call("c2")));
  const { runtime, store, executionId } = await executeDerived(ir, {
    adapterOptions: {
      invoke: async (request) => {
        calls += 1;
        return calls === 1
          ? {
              operationId: request.operationId,
              status: "failed",
              summary: "first failed",
              observedAt: 1_000,
              evidence: [],
              consumedEffects: [],
              effectsKnown: true,
              error: { code: "boom", message: "first failed" },
            }
          : completedResult(request.operationId);
      },
    },
  });
  const status = await waitForStatus(runtime, executionId, "failed");
  assert.equal(status?.error?.code, "boom");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.calls.length, 1);
  assert.deepEqual(material?.report.untriedPaths, ["root/steps[1]"]);
  assert.equal(calls, 1);
  await runtime.shutdown();
});

test("multi-step sequence terminal summary lists prior completed steps when a later step fails and lists all steps on completion", async () => {
  let calls = 0;
  const ir = document(sequence(call("s1"), call("s2")));
  const { runtime, executionId } = await executeDerived(ir, {
    adapterOptions: {
      invoke: async (request) => {
        calls += 1;
        if (calls === 1) {
          return {
            ...completedResult(request.operationId),
            summary: "placed cell (1,64,2)",
          };
        }
        return {
          operationId: request.operationId,
          status: "failed",
          summary: "second step rejected",
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
          error: { code: "support_face_not_visible", message: "second step rejected" },
        };
      },
    },
  });
  const failedStatus = await waitForStatus(runtime, executionId, "failed");
  assert.match(
    failedStatus?.summary ?? "",
    /completed 1 prior step\(s\) before stopping: \[s1: placed cell \(1,64,2\)\]/
  );
  await runtime.shutdown();

  let okCalls = 0;
  const okRun = await executeDerived(ir, {
    adapterOptions: {
      invoke: async (request) => {
        okCalls += 1;
        return {
          ...completedResult(request.operationId),
          summary: `step ${okCalls} done`,
        };
      },
    },
  });
  const okStatus = await waitForStatus(okRun.runtime, okRun.executionId, "completed");
  assert.match(
    okStatus?.summary ?? "",
    /steps \(2\): \[s1: step 1 done; s2: step 2 done\]/
  );
  await okRun.runtime.shutdown();

  // Cancelling between steps (after s1 and s2 complete, before s3 dispatches)
  // must report all 2 completed steps without undercounting or duplicating s2.
  const ir3 = document(sequence(call("s1"), call("s2"), call("s3")));
  let cancelCalls = 0;
  let releaseS2!: () => void;
  const s2Entered = new Promise<void>((resolve) => {
    releaseS2 = resolve;
  });
  let finishS2!: () => void;
  const s2Gate = new Promise<void>((resolve) => {
    finishS2 = resolve;
  });
  const cancelledRun = await executeDerived(ir3, {
    adapterOptions: {
      invoke: async (request) => {
        cancelCalls += 1;
        if (cancelCalls === 1) {
          return {
            ...completedResult(request.operationId),
            summary: "placed cell (1,64,2)",
          };
        }
        if (cancelCalls === 2) {
          releaseS2();
          await s2Gate;
          return {
            ...completedResult(request.operationId),
            summary: "placed cell (2,64,2)",
          };
        }
        return {
          ...completedResult(request.operationId),
          summary: "should not dispatch",
        };
      },
    },
  });
  await s2Entered;
  const cancelRes = await cancelledRun.runtime.cancel(
    cancelledRun.executionId,
    { requestId: "cancel-between-steps", reason: "stop after s2" },
  );
  assert.equal(cancelRes.kind, "requested");
  finishS2();
  const cancelledStatus = await waitForStatus(
    cancelledRun.runtime,
    cancelledRun.executionId,
    "cancelled",
  );
  assert.equal(cancelCalls, 2);
  assert.match(
    cancelledStatus?.summary ?? "",
    /completed 2 prior step\(s\) before stopping: \[s1: placed cell \(1,64,2\); s2: placed cell \(2,64,2\)\]/
  );
  // Ensure s2's summary is not duplicated after the bracketed list.
  assert.equal(
    (cancelledStatus?.summary ?? "").match(/placed cell \(2,64,2\)/g)?.length,
    1
  );
  await cancelledRun.runtime.shutdown();
});

test("a false precondition stops the remaining sequence", async () => {
  const ir = document(
    sequence(
      {
        type: "if",
        condition: {
          op: "compare",
          cmp: "eq",
          left: literal(1),
          right: literal(2),
        },
        then: call("c1"),
        else: call("never"),
        onFalse: "stop",
        onUnknown: "stop",
      },
      call("c2")
    )
  );
  const { runtime, store, executionId, adapter } = await executeDerived(ir);
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.calls.length, 0);
  assert.equal(material?.report.stopReason, "precondition_false");
  assert.deepEqual(material?.report.untriedPaths, [
    "root/steps[0]/then",
    "root/steps[0]/else",
    "root/steps[1]",
  ]);
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("an unknown precondition stops without dispatching", async () => {
  const ir = document(
    sequence(
      {
        type: "if",
        condition: {
          op: "compare",
          cmp: "lt",
          left: callRef("missing", "value"),
          right: literal(1),
        },
        then: call("c1"),
        onFalse: "stop",
        onUnknown: "stop",
      },
      call("c2")
    )
  );
  const { runtime, store, executionId, adapter } = await executeDerived(ir);
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.stopReason, "precondition_unknown");
  assert.deepEqual(material?.report.untriedPaths, [
    "root/steps[0]/then",
    "root/steps[1]",
  ]);
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("a true precondition runs then and continues the sequence", async () => {
  const ir = document(
    sequence(
      {
        type: "if",
        condition: {
          op: "compare",
          cmp: "eq",
          left: literal(1),
          right: literal(1),
        },
        then: call("c1"),
        onFalse: "stop",
        onUnknown: "stop",
      },
      call("c2")
    )
  );
  const { runtime, store, executionId } = await executeDerived(ir);
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.calls.length, 2);
  assert.equal(material?.report.stopReason, undefined);
  await runtime.shutdown();
});

test("a guarded step output binds to a later call", async () => {
  const ir = document(
    sequence(
      {
        type: "if",
        condition: {
          op: "compare",
          cmp: "eq",
          left: literal(1),
          right: literal(1),
        },
        then: call("c1"),
        onFalse: "stop",
        onUnknown: "stop",
      },
      call("c2", { target: callRef("c1", "gathered") })
    )
  );
  const { runtime, store, executionId, adapter } = await executeDerived(ir, {
    adapterOptions: {
      result: {
        ...completedResult("op"),
        output: { gathered: "oak" },
      },
    },
  });
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.calls.length, 2);
  assert.equal(adapter.invocations.length, 2);
  assert.deepEqual(material?.report.calls[1]?.inputs, { target: "oak" });
  await runtime.shutdown();
});

test("a stop inside a foreach body stops later iterations and steps", async () => {
  const ir = document(
    sequence(
      {
        type: "foreach",
        over: inputRef("items"),
        itemAs: "item",
        maxItems: 2,
        body: {
          type: "if",
          condition: {
            op: "compare",
            cmp: "eq",
            left: literal(1),
            right: literal(2),
          },
          then: call("c1"),
          onFalse: "stop",
          onUnknown: "stop",
        },
      },
      call("c2")
    )
  );
  const { runtime, store, executionId, adapter } = await executeDerived(ir, {
    inputs: { items: [1, 2] },
  });
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.stopReason, "precondition_false");
  assert.equal(material?.report.calls.length, 0);
  assert.ok(
    material?.report.untriedPaths.some((path) => path.includes("steps[1]"))
  );
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("a stop inside a repeat body stops later iterations", async () => {
  const ir = document(
    sequence(
      {
        type: "repeat",
        maxIterations: 2,
        body: {
          type: "if",
          condition: {
            op: "compare",
            cmp: "eq",
            left: literal(1),
            right: literal(2),
          },
          then: call("c1"),
          onFalse: "stop",
          onUnknown: "stop",
        },
      }
    )
  );
  const { runtime, store, executionId, adapter } = await executeDerived(ir);
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.stopReason, "precondition_false");
  assert.equal(material?.report.calls.length, 0);
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("if executes then/else/unknown branches without leaking values", async () => {
  const condition = {
    op: "compare" as const,
    cmp: "eq" as const,
    left: inputRef("mode"),
    right: literal("go"),
  };
  const ir = document({
    type: "if",
    condition,
    then: call("thenCall"),
    else: call("elseCall"),
    unknown: call("unknownCall"),
  });

  const trueRun = await executeDerived(ir, { inputs: { mode: "go" } });
  await waitForStatus(trueRun.runtime, trueRun.executionId, "completed");
  let material = await trueRun.store.findByExecutionId(trueRun.executionId);
  assert.equal(material?.report.calls.length, 1);
  assert.ok(material?.report.calls[0]?.path.endsWith("then"));
  await trueRun.runtime.shutdown();

  const falseRun = await executeDerived(ir, { inputs: { mode: "stop" } });
  await waitForStatus(falseRun.runtime, falseRun.executionId, "completed");
  material = await falseRun.store.findByExecutionId(falseRun.executionId);
  assert.equal(material?.report.calls.length, 1);
  assert.ok(material?.report.calls[0]?.path.endsWith("else"));
  await falseRun.runtime.shutdown();

  const unknownRun = await executeDerived(ir, { inputs: {} });
  const unknownStatus = await waitForStatus(
    unknownRun.runtime,
    unknownRun.executionId,
    "completed",
  );
  assert.equal(unknownStatus?.status, "completed");
  material = await unknownRun.store.findByExecutionId(
    unknownRun.executionId,
  );
  assert.ok(material?.report.calls[0]?.path.endsWith("unknown"));
  await unknownRun.runtime.shutdown();

  const missingUnknownBranch = document({
    type: "if",
    condition,
    then: call("thenCall"),
    else: call("elseCall"),
  });
  const failRun = await executeDerived(missingUnknownBranch, {
    inputs: {},
  });
  const failed = await waitForStatus(
    failRun.runtime,
    failRun.executionId,
    "failed",
  );
  assert.equal(failed?.error?.code, "unresolved_condition");
  assert.equal(failRun.adapter.invocations.length, 0);
  const failedMaterial = await failRun.store.findByExecutionId(
    failRun.executionId,
  );
  assert.deepEqual(failedMaterial?.report.untriedPaths, [
    "root/then",
    "root/else",
  ]);
  await failRun.runtime.shutdown();
});

test("foreach preserves stable order and enforces maxItems and call budget", async () => {
  const ir = document({
    type: "foreach",
    over: inputRef("items"),
    itemAs: "item",
    maxItems: 3,
    body: call("loopCall", { value: itemRef("id") }),
  });
  const run = await executeDerived(ir, {
    inputs: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
  });
  await waitForStatus(run.runtime, run.executionId, "completed");
  let material = await run.store.findByExecutionId(run.executionId);
  assert.equal(material?.report.calls.length, 3);
  assert.deepEqual(material?.program.calls["root/body[i=1]"]?.output, {
    gathered: 1,
  });
  assert.equal(material?.budget.loopIterations, 3);
  assert.ok(
    material?.program.trace?.some((entry) => entry.node === "foreach"),
  );
  await run.runtime.shutdown();

  const tooMany = await executeDerived(
    document({
      type: "foreach",
      over: inputRef("items"),
      itemAs: "item",
      maxItems: 2,
      body: call("loopCall"),
    }),
    { inputs: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] } },
  );
  const failed = await waitForStatus(
    tooMany.runtime,
    tooMany.executionId,
    "failed",
  );
  assert.equal(failed?.error?.code, "limit_exceeded");
  assert.equal(tooMany.adapter.invocations.length, 0);
  await tooMany.runtime.shutdown();

  const budget = await executeDerived(ir, {
    inputs: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    maxCalls: 2,
  });
  const exhausted = await waitForStatus(
    budget.runtime,
    budget.executionId,
    "failed",
  );
  assert.equal(exhausted?.error?.code, "budget_exhausted");
  assert.equal(exhausted?.completeness, "partial");
  assert.equal(budget.adapter.invocations.length, 2);
  await budget.runtime.shutdown();
});

test("a foreach body failure reports the remaining item paths", async () => {
  let iteration = 0;
  const run = await executeDerived(
    document({
      type: "foreach",
      over: inputRef("items"),
      itemAs: "item",
      maxItems: 3,
      body: call("loopCall"),
    }),
    {
      inputs: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
      adapterOptions: {
        invoke: async (request) => {
          iteration += 1;
          return iteration === 2
            ? {
                operationId: request.operationId,
                status: "failed",
                summary: "second item failed",
                observedAt: 1_000,
                evidence: [],
                consumedEffects: [],
                effectsKnown: true,
                error: { code: "item_failed", message: "second item failed" },
              }
            : completedResult(request.operationId);
        },
      },
    },
  );
  const status = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(status?.error?.code, "item_failed");
  const material = await run.store.findByExecutionId(run.executionId);
  assert.equal(material?.report.calls.length, 2);
  assert.deepEqual(material?.report.untriedPaths, ["root/body[i=2]"]);
  await run.runtime.shutdown();
});

test("repeat honors maxIterations and until conditions", async () => {
  const ir = document({
    type: "repeat",
    maxIterations: 3,
    body: call("repeatCall"),
    until: {
      op: "compare",
      cmp: "eq",
      left: inputRef("stop"),
      right: literal(true),
    },
  });
  const stop = await executeDerived(ir, { inputs: { stop: true } });
  await waitForStatus(stop.runtime, stop.executionId, "completed");
  let material = await stop.store.findByExecutionId(stop.executionId);
  assert.equal(material?.report.calls.length, 1);
  await stop.runtime.shutdown();

  assert.equal(material?.report.stopReason, "until_satisfied");
  assert.ok(
    material?.program.trace?.some((entry) => entry.node === "repeat"),
  );

  const runAll = await executeDerived(ir, { inputs: { stop: false } });
  await waitForStatus(runAll.runtime, runAll.executionId, "completed");
  material = await runAll.store.findByExecutionId(runAll.executionId);
  assert.equal(material?.report.calls.length, 3);
  assert.equal(material?.budget.loopIterations, 3);
  assert.equal(material?.report.stopReason, "max_iterations_reached");
  await runAll.runtime.shutdown();

  const nestedBound = await executeDerived(
    document(
      sequence({
        type: "repeat",
        maxIterations: 2,
        body: call("boundedCall"),
      }),
    ),
    { inputs: {} },
  );
  await waitForStatus(
    nestedBound.runtime,
    nestedBound.executionId,
    "completed",
  );
  const nestedMaterial = await nestedBound.store.findByExecutionId(
    nestedBound.executionId,
  );
  assert.equal(
    nestedMaterial?.report.stopReason,
    "max_iterations_reached",
  );
  await nestedBound.runtime.shutdown();

  const unknownUntil = await executeDerived(
    document({
      type: "repeat",
      maxIterations: 2,
      body: call("repeatCall"),
      until: {
        op: "compare",
        cmp: "eq",
        left: inputRef("missing"),
        right: literal(true),
      },
    }),
    { inputs: {} },
  );
  const failed = await waitForStatus(
    unknownUntil.runtime,
    unknownUntil.executionId,
    "failed",
  );
  assert.equal(failed?.error?.code, "unresolved_condition");
  assert.equal(unknownUntil.adapter.invocations.length, 1);
  const unknownMaterial = await unknownUntil.store.findByExecutionId(
    unknownUntil.executionId,
  );
  assert.deepEqual(unknownMaterial?.report.untriedPaths, [
    "root/body[i=1]",
  ]);
  await unknownUntil.runtime.shutdown();
});

test("a failed repeat body reports the remaining iteration paths", async () => {
  const run = await executeDerived(
    document({
      type: "repeat",
      maxIterations: 3,
      body: call("repeatCall"),
    }),
    {
      adapterOptions: {
        invoke: async (request) => ({
          ...completedResult(request.operationId),
          status: "failed",
          summary: "body failed",
        }),
      },
    },
  );
  const failed = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(failed?.error?.code, "operation_failed");
  assert.equal(run.adapter.invocations.length, 1);
  const material = await run.store.findByExecutionId(run.executionId);
  assert.deepEqual(material?.report.untriedPaths, [
    "root/body[i=1]",
    "root/body[i=2]",
  ]);
  await run.runtime.shutdown();
});

test("a loop budget stop preserves completed calls as partial", async () => {
  const run = await executeDerived(
    document({
      type: "foreach",
      over: inputRef("items"),
      itemAs: "item",
      maxItems: 2,
      body: call("loopCall"),
    }),
    {
      inputs: { items: [{ id: 1 }, { id: 2 }] },
      maxLoopIterations: 1,
    },
  );
  const failed = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(failed?.error?.code, "budget_exhausted");
  assert.equal(failed?.completeness, "partial");
  assert.equal(run.adapter.invocations.length, 1);
  const material = await run.store.findByExecutionId(run.executionId);
  assert.equal(material?.report.calls.length, 1);
  assert.equal(material?.budget.loopIterations, 1);
  assert.deepEqual(material?.report.untriedPaths, []);
  await run.runtime.shutdown();
});

test("a resumed derived execution reuses completed base call outputs", async () => {
  const ir = document(
    sequence(call("c1"), call("c2")),
    { value: callRef("c1", "gathered") },
  );
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:resume",
  });
  const description = irFixedDescription(ir, [BASE_REF], {
    inputs: {},
  });
  const adapter = createFakeAdapter();
  const store = createInMemoryExecutionMaterialStore();
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  const resumed: typeof base = {
    ...base,
    program: {
      ...base.program,
      calls: {
        "root/steps[0]": {
          path: "root/steps[0]",
          callId: "c1",
          ref: BASE_REF,
          status: "completed",
          output: { gathered: 9 },
          summary: "already completed",
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        },
      },
    },
  };
  await store.create(resumed);
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  await runtime.start({
    executionId: "exec-resume",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-resume", "completed");
  const material = await store.findByExecutionId("exec-resume");
  assert.equal(adapter.invocations.length, 1);
  assert.deepEqual(material?.report.output, { value: 9 });
  await runtime.shutdown();
});

function resumedMaterial(
  ir: SkillIrDocument,
): ReturnType<typeof createExecutionMaterial> {
  const description = irFixedDescription(ir, [BASE_REF], { inputs: {} });
  return createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: "origin:resumed-derived",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: createFakeAdapter().port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
}

test("a memoized failed base call stops without replay", async () => {
  const ir = document(sequence(call("c1"), call("c2")));
  const base = resumedMaterial(ir);
  const material = {
    ...base,
    program: {
      ...base.program,
      calls: {
        "root/steps[0]": {
          path: "root/steps[0]",
          callId: "c1",
          ref: BASE_REF,
          status: "failed" as const,
          summary: "previously failed",
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
          error: { code: "boom", message: "previously failed" },
        },
      },
    },
  };
  const store = createInMemoryExecutionMaterialStore();
  await store.create(material);
  const adapter = createFakeAdapter();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  await runtime.start({
    executionId: "exec-memo-failed",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(
    runtime,
    "exec-memo-failed",
    "failed",
  );
  assert.equal(status?.error?.code, "boom");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("memoized unknown and cancelled calls stop without dispatch", async () => {
  const cases: ReadonlyArray<{
    readonly status: "unknown" | "cancelled";
    readonly expected: "unknown" | "cancelled";
  }> = [
    { status: "unknown", expected: "unknown" },
    { status: "cancelled", expected: "cancelled" },
  ];
  for (const entry of cases) {
    const ir = document(sequence(call("c1"), call("c2")));
    const base = resumedMaterial(ir);
    const material = {
      ...base,
      program: {
        ...base.program,
        calls: {
          "root/steps[0]": {
            path: "root/steps[0]",
            callId: "c1",
            ref: BASE_REF,
            status: entry.status,
            summary: `previously ${entry.status}`,
            observedAt: 1_000,
            evidence: [],
            consumedEffects: [],
            effectsKnown: false,
            error: { code: "previous", message: `previously ${entry.status}` },
          },
        },
      },
    };
    const store = createInMemoryExecutionMaterialStore();
    await store.create(material);
    const adapter = createFakeAdapter();
    const runtime = createSkillExecutionRuntime({
      store,
      clock: () => 2_000,
    });
    const executionId = `exec-memo-${entry.status}`;
    await runtime.start({
      executionId,
      materialRef: material.materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    });
    await waitForStatus(runtime, executionId, entry.expected);
    assert.equal(adapter.invocations.length, 0);
    await runtime.shutdown();
  }
});

test("a dispatching operation at a nested call path stays unknown", async () => {
  const ir = document(sequence(call("c1"), call("c2")));
  const base = resumedMaterial(ir);
  const material = {
    ...base,
    program: {
      ...base.program,
      pendingOperation: {
        path: "root/steps[0]",
        operationId: "op-pending",
        implementation: {
          registrationId: "reg-1",
          providerRegistrationRevision: "rev-1",
          bindingKey: "binding.gather",
          implementationId: "impl.gather",
          implementationVersion: "1.0.0",
        },
        status: "dispatching" as const,
        preparedAt: 1_000,
      },
    },
  };
  const store = createInMemoryExecutionMaterialStore();
  await store.create(material);
  const adapter = createFakeAdapter();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  await runtime.start({
    executionId: "exec-pending-derived",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(
    runtime,
    "exec-pending-derived",
    "unknown",
  );
  assert.equal(status?.error?.code, "operation_unknown");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("resumed base calls are not charged or dispatched again", async () => {
  const ir = document(sequence(call("c1"), call("c2")));
  const description = irFixedDescription(ir, [BASE_REF], {
    inputs: {},
    maxCalls: 2,
  });
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:resume-budget",
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  const completedCall = (path: string, callId: string) => ({
    path,
    callId,
    ref: BASE_REF,
    status: "completed" as const,
    output: { gathered: 1 },
    summary: "completed",
    observedAt: 1_000,
    evidence: [],
    consumedEffects: [],
    effectsKnown: true,
  });
  const material = {
    ...base,
    budget: { ...base.budget, calls: 2 },
    program: {
      ...base.program,
      calls: {
        "root/steps[0]": completedCall("root/steps[0]", "c1"),
        "root/steps[1]": completedCall("root/steps[1]", "c2"),
      },
    },
  };
  const store = createInMemoryExecutionMaterialStore();
  await store.create(material);
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  await runtime.start({
    executionId: "exec-resume-budget",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-resume-budget", "completed");
  const stored = await store.findByExecutionId("exec-resume-budget");
  assert.equal(stored?.budget.calls, 2);
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("resumed loop iterations are not charged again", async () => {
  const ir = document({
    type: "foreach",
    over: inputRef("items"),
    itemAs: "item",
    maxItems: 3,
    body: call("loopCall"),
  });
  const description = irFixedDescription(ir, [BASE_REF], {
    inputs: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    maxLoopIterations: 2,
  });
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:resume-loop",
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  const calls: Record<string, CallOutput> = {};
  const iterations: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const path = `root/body[i=${index}]`;
    iterations.push(path);
    calls[path] = {
      path,
      callId: "loopCall",
      ref: BASE_REF,
      status: "completed",
      output: { gathered: 1 },
      summary: "completed",
      observedAt: 1_000,
      evidence: [],
      consumedEffects: [],
      effectsKnown: true,
    };
  }
  const material = {
    ...base,
    program: {
      ...base.program,
      calls,
      completedLoopIterations: iterations,
    },
  };
  const store = createInMemoryExecutionMaterialStore();
  await store.create(material);
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  await runtime.start({
    executionId: "exec-resume-loop",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-resume-loop", "completed");
  const stored = await store.findByExecutionId("exec-resume-loop");
  assert.equal(stored?.budget.loopIterations, 0);
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

interface CrashHarness {
  readonly store: ExecutionMaterialStore;
  readonly crashed: Promise<void>;
  crashWhen(predicate: (material: ExecutionMaterial) => boolean): void;
  /** Simulate a fresh process over the last successfully persisted state. */
  recover(): void;
}

/**
 * Wrap a material store and make persistence fail from a chosen snapshot on,
 * exactly like a process that dies between two durable writes. The snapshot
 * that would have been written is never stored, so the restart reads the
 * preceding state.
 */
function createCrashHarness(inner: ExecutionMaterialStore): CrashHarness {
  let predicate: ((material: ExecutionMaterial) => boolean) | undefined;
  let dead = false;
  let signalCrash: () => void = () => undefined;
  const crashed = new Promise<void>((resolve) => {
    signalCrash = resolve;
  });
  const store: ExecutionMaterialStore = {
    create: (material) => inner.create(material),
    get: (materialRef) => inner.get(materialRef),
    findByExecutionId: (executionId) => inner.findByExecutionId(executionId),
    listPending: (limit) => inner.listPending(limit),
    delete: (materialRef) => inner.delete(materialRef),
    async update(material, expectedVersion) {
      if (dead) {
        throw new Error("simulated crash: persistence is unavailable");
      }
      if (predicate?.(material) === true) {
        dead = true;
        signalCrash();
        throw new Error("simulated crash: write did not reach the store");
      }
      await inner.update(material, expectedVersion);
    },
  };
  return {
    store,
    crashed,
    crashWhen(next) {
      predicate = next;
    },
    recover() {
      dead = false;
      predicate = undefined;
    },
  };
}

function createHarnessMaterial(
  description: FixedExecutionDescription,
  materialRef: string,
): ExecutionMaterial {
  return createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: { portId: "port.test", scopeId: "s1" },
    environment: environment(),
    clock: () => 1_000,
  });
}

test("a crash after a nested dispatch reconciles by operation id and resumes", async () => {
  const ir = document(sequence(call("c1"), call("c2")), {
    value: callRef("c1", "gathered"),
  });
  const description = irFixedDescription(ir, [BASE_REF], { inputs: {} });
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: completedResult(operationId, { gathered: 7 }),
    }),
  });
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:crash-nested",
  });
  const material = createHarnessMaterial(description, materialRef);
  const inner = createInMemoryExecutionMaterialStore();
  const harness = createCrashHarness(inner);
  await harness.store.create(material);
  // The call result is recorded only after `invoke` returned; failing this
  // write leaves the persisted checkpoint at `dispatching`.
  harness.crashWhen(
    (state) =>
      state.program.pendingOperation === undefined &&
      state.program.calls["root/steps[0]"] !== undefined,
  );
  const first = createSkillExecutionRuntime({
    store: harness.store,
    clock: () => 2_000,
  });
  await first.start({
    executionId: "exec-crash-nested",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await harness.crashed;
  await first.shutdown();
  const crashedState = await inner.findByExecutionId("exec-crash-nested");
  assert.equal(crashedState?.program.pendingOperation?.status, "dispatching");
  assert.equal(adapter.invocations.length, 1);
  const dispatchedId = adapter.invocations[0]!;

  harness.recover();
  const second = createSkillExecutionRuntime({
    store: harness.store,
    clock: () => 3_000,
  });
  await second.start({
    executionId: "exec-crash-nested",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(
    second,
    "exec-crash-nested",
    "completed",
  );
  assert.equal(status?.completeness, "complete");
  assert.equal(adapter.invocations[0], dispatchedId);
  assert.equal(
    adapter.invocations.filter((operationId) => operationId === dispatchedId)
      .length,
    1,
  );
  assert.equal(adapter.invocations.length, 2);
  const stored = await inner.findByExecutionId("exec-crash-nested");
  assert.equal(stored?.program.pendingOperation, undefined);
  assert.deepEqual(
    stored?.report.calls.map((entry) => entry.path),
    ["root/steps[0]", "root/steps[1]"],
  );
  assert.equal(stored?.report.calls[0]?.kind, "base");
  assert.equal(stored?.report.calls[0]?.ref.skillId, BASE_REF.skillId);
  assert.equal(stored?.report.calls[0]?.callId, "c1");
  assert.deepEqual(stored?.report.output, { value: 7 });
  await second.shutdown();
});

test("a parked unknown nested operation resumes without stale terminal facts", async () => {
  const ir = document(sequence(call("c1"), call("c2")), {
    value: callRef("c1", "gathered"),
  });
  const description = irFixedDescription(ir, [BASE_REF], { inputs: {} });
  const unconfirmed = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: {
        ...completedResult(operationId, { gathered: 5 }),
        consumedEffects: [{ effectKey: "item.wood", amount: 5 }],
        effectsKnown: false,
      },
    }),
  });
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: completedResult(operationId, { gathered: 7 }),
    }),
  });
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:parked-nested",
  });
  const base = createHarnessMaterial(description, materialRef);
  const priorCall = {
    path: "root/steps[0]",
    callId: "c1",
    ref: BASE_REF,
    status: "unknown" as const,
    summary: "pending lookup",
    observedAt: 1_200,
    evidence: [],
    consumedEffects: [{ effectKey: "item.wood", amount: 2 }],
    // The prior call was status-unknown but its effects were known; the new
    // lookup reports completed with an unconfirmed boundary. The parked
    // execution must still report completeness unknown.
    effectsKnown: true,
    error: { code: "operation_unknown", message: "pending lookup" },
  };
  const parked: ExecutionMaterial = {
    ...base,
    executionId: "exec-parked-nested",
    program: {
      ...base.program,
      phase: "unknown",
      calls: { "root/steps[0]": priorCall },
      // An older checkpoint carries no callId/ref; the prior call report is
      // the exact identity source during reconciliation.
      pendingOperation: {
        path: "root/steps[0]",
        operationId: "op-parked-nested",
        implementation: IMPLEMENTATION,
        status: "dispatching",
        preparedAt: 1_000,
      },
    },
    report: {
      ...base.report,
      executionId: "exec-parked-nested",
      status: "unknown",
      calls: [
        {
          path: "root/steps[0]",
          callId: "c1",
          ref: BASE_REF,
          kind: "base",
          status: "unknown",
          operationId: "op-parked-nested",
          summary: "pending lookup",
          observedAt: 1_200,
          evidence: [],
          consumedEffects: [{ effectKey: "item.wood", amount: 2 }],
        },
      ],
      observedEffects: [{ effectKey: "item.wood", amount: 2 }],
      error: { code: "operation_unknown", message: "pending lookup" },
      stopReason: "unknown_side_effect_pending_reconciliation",
      endedAt: 1_500,
      completeness: "unknown",
    },
  };
  const store = createInMemoryExecutionMaterialStore();
  await store.create(parked);
  // A first lookup cannot confirm the effect boundary: it must stay parked
  // and must not rewrite the recorded call or observed effects.
  const first = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const firstOutcome = await first.start({
    executionId: "exec-parked-nested",
    materialRef,
    adapter: unconfirmed.port,
    grantAuthority: allowAllGrants,
  });
  const stillParked = await store.findByExecutionId("exec-parked-nested");
  // The Adapter confirmed its operation, but the effect boundary and the
  // remaining IR are unresolved: the derived execution must stay unknown.
  assert.equal(firstOutcome.kind, "accepted");
  if (firstOutcome.kind === "accepted") {
    assert.equal(firstOutcome.status, "unknown");
    assert.equal(firstOutcome.status, stillParked?.report.status);
  }
  assert.equal(stillParked?.report.status, "unknown");
  assert.equal(stillParked?.report.completeness, "unknown");
  assert.equal(
    stillParked?.report.stopReason,
    "unknown_side_effect_pending_reconciliation",
  );
  assert.equal(stillParked?.report.error?.code, "operation_unknown");
  assert.equal(stillParked?.report.endedAt, undefined);
  assert.equal(stillParked?.program.phase, "unknown");
  assert.equal(
    stillParked?.program.pendingOperation?.status,
    "dispatching",
  );
  assert.deepEqual(
    stillParked?.program.calls["root/steps[0]"]?.consumedEffects,
    [{ effectKey: "item.wood", amount: 2 }],
  );
  assert.deepEqual(stillParked?.report.observedEffects, [
    { effectKey: "item.wood", amount: 2 },
  ]);
  assert.equal(unconfirmed.invocations.length, 0);
  await first.shutdown();

  const runtime = createSkillExecutionRuntime({ store, clock: () => 3_000 });
  await runtime.start({
    executionId: "exec-parked-nested",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(
    runtime,
    "exec-parked-nested",
    "completed",
  );
  assert.equal(status?.completeness, "complete");
  assert.equal(status?.error, undefined);
  assert.equal(adapter.invocations.length, 1);
  assert.notEqual(adapter.invocations[0], "op-parked-nested");
  const stored = await store.findByExecutionId("exec-parked-nested");
  assert.equal(stored?.report.stopReason, undefined);
  assert.deepEqual(stored?.report.output, { value: 7 });
  assert.deepEqual(
    stored?.report.calls.map((entry) => entry.path),
    ["root/steps[0]", "root/steps[1]"],
  );
  assert.equal(stored?.report.calls[0]?.status, "completed");
  assert.equal(stored?.report.calls[0]?.callId, "c1");
  assert.deepEqual(stored?.report.calls[0]?.consumedEffects, []);
  // The confirmed lookup supersedes the prior unknown effect observation.
  assert.deepEqual(stored?.report.observedEffects, []);
  assert.equal(stored?.program.calls["root/steps[0]"]?.status, "completed");
  await runtime.shutdown();
});

test("a crash before an iteration completion reuses the saved call and re-charges once", async () => {
  const ir = document({
    type: "foreach",
    over: inputRef("items"),
    itemAs: "item",
    maxItems: 3,
    body: call("loopCall"),
  });
  const description = irFixedDescription(ir, [BASE_REF], {
    inputs: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    maxLoopIterations: 8,
  });
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:crash-loop",
  });
  const material = createHarnessMaterial(description, materialRef);
  const inner = createInMemoryExecutionMaterialStore();
  const harness = createCrashHarness(inner);
  await harness.store.create(material);
  // Fail the write that would have marked iteration 0 complete.
  harness.crashWhen(
    (state) => state.program.completedLoopIterations?.length === 1,
  );
  const first = createSkillExecutionRuntime({
    store: harness.store,
    clock: () => 2_000,
  });
  await first.start({
    executionId: "exec-crash-loop",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await harness.crashed;
  await first.shutdown();
  const crashedState = await inner.findByExecutionId("exec-crash-loop");
  assert.deepEqual(crashedState?.program.completedLoopIterations, []);
  assert.equal(crashedState?.budget.loopIterations, 1);
  assert.notEqual(
    crashedState?.program.calls["root/body[i=0]"],
    undefined,
  );
  assert.equal(adapter.invocations.length, 1);
  const firstId = adapter.invocations[0]!;

  harness.recover();
  const second = createSkillExecutionRuntime({
    store: harness.store,
    clock: () => 3_000,
  });
  await second.start({
    executionId: "exec-crash-loop",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(second, "exec-crash-loop", "completed");
  assert.equal(status?.completeness, "complete");
  assert.equal(
    adapter.invocations.filter((operationId) => operationId === firstId)
      .length,
    1,
  );
  assert.equal(adapter.invocations.length, 3);
  const stored = await inner.findByExecutionId("exec-crash-loop");
  assert.equal(stored?.report.calls.length, 3);
  const replayedIteration = stored?.program.calls["root/body[i=0]"];
  assert.equal(replayedIteration?.status, "completed");
  assert.deepEqual(replayedIteration?.output, { gathered: 1 });
  assert.equal(replayedIteration?.evidence.length, 1);
  // The interrupted iteration 0 is charged again on resume; completed
  // iterations are not. This is the documented mid-loop budget window.
  assert.equal(stored?.budget.loopIterations, 4);
  await second.shutdown();
});

test("a crash after prepare retries the same operation id without replay", async () => {
  const description = fixedDescription();
  let lookups = 0;
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 2 }],
    invoke: async (request) => ({
      ...completedResult(request.operationId),
      consumedEffects: [{ effectKey: "item.wood", amount: 2 }],
    }),
    reserveEffect: async () => ({ kind: "reserved" }),
    settleEffect: async () => undefined,
    getOperationStatus: async () => {
      lookups += 1;
      return { status: "unknown", reason: "prepared was never dispatched" };
    },
  });
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:crash-prepared",
  });
  const material = createHarnessMaterial(description, materialRef);
  const inner = createInMemoryExecutionMaterialStore();
  const harness = createCrashHarness(inner);
  await harness.store.create(material);
  // Fail the write that would have marked the operation `dispatching`, so the
  // persisted checkpoint stays `prepared` and the Adapter was never invoked.
  harness.crashWhen(
    (state) => state.program.pendingOperation?.status === "dispatching",
  );
  const first = createSkillExecutionRuntime({
    store: harness.store,
    clock: () => 2_000,
  });
  await first.start({
    executionId: "exec-crash-prepared",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await harness.crashed;
  await first.shutdown();
  const crashedState = await inner.findByExecutionId("exec-crash-prepared");
  assert.equal(crashedState?.program.pendingOperation?.status, "prepared");
  assert.equal(crashedState?.budget.calls, 1);
  assert.equal(adapter.invocations.length, 0);
  assert.equal(adapter.reservations.length, 1);
  const operationId = crashedState?.program.pendingOperation?.operationId;
  assert.equal(typeof operationId, "string");

  harness.recover();
  const second = createSkillExecutionRuntime({
    store: harness.store,
    clock: () => 3_000,
  });
  const resumed = await second.start({
    executionId: "exec-crash-prepared",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(resumed.kind, "accepted", JSON.stringify(resumed));
  await waitForStatus(second, "exec-crash-prepared", "completed");
  assert.equal(lookups, 0);
  assert.deepEqual(adapter.invocations, [operationId]);
  assert.deepEqual(adapter.reservations, [operationId, operationId]);
  assert.deepEqual(adapter.settlements, [operationId]);
  const stored = await inner.findByExecutionId("exec-crash-prepared");
  assert.equal(stored?.budget.calls, 1);
  assert.deepEqual(stored?.budget.effects["item.wood"], {
    reserved: 0,
    consumed: 2,
  });
  await second.shutdown();
});

test("nested untried paths propagate to the parent report", async () => {
  const childIr = document(
    sequence(
      call("childFails", { missing: inputRef("absent") }),
      call("childLater"),
    ),
  );
  const rootIr = document(
    sequence(callTo(CHILD_REF, "rootCall")),
  );
  const run = await executeDerived(rootIr, {
    description: nestedDescription(childIr, rootIr),
  });
  const failed = await waitForStatus(
    run.runtime,
    run.executionId,
    "failed",
  );
  assert.equal(failed?.error?.code, "unresolved_value");
  const material = await run.store.findByExecutionId(run.executionId);
  assert.deepEqual(material?.report.untriedPaths, [
    "root/steps[0]/call/steps[1]",
  ]);
  assert.equal(run.adapter.invocations.length, 0);
  await run.runtime.shutdown();
});

test("the node trace cap stops appending without failing execution", async () => {
  const ir = document(sequence(call("c1")));
  const base = resumedMaterial(ir);
  const material = {
    ...base,
    program: {
      ...base.program,
      trace: Array.from({ length: 512 }, (_, index) => ({
        path: `p${index}`,
        node: "call",
      })),
    },
  };
  const store = createInMemoryExecutionMaterialStore();
  await store.create(material);
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  await runtime.start({
    executionId: "exec-trace-cap",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-trace-cap", "completed");
  const stored = await store.findByExecutionId("exec-trace-cap");
  assert.equal(stored?.program.trace?.length, 512);
  await runtime.shutdown();
});

test("a derived completion with an unknown effect boundary stays reconcilable", async () => {
  const run = await executeDerived(document(sequence(call("c1"))), {
    adapterOptions: {
      effects: [{ effectKey: "item.wood", amount: 1 }],
      result: {
        ...completedResult("op"),
        consumedEffects: [{ effectKey: "item.wood", amount: 1 }],
        effectsKnown: false,
      },
    },
  });
  const status = await waitForStatus(run.runtime, run.executionId, "completed");
  assert.equal(status?.completeness, "unknown");
  const material = await run.store.findByExecutionId(run.executionId);
  assert.equal(material?.report.stopReason, "effect_boundary_unknown");
  assert.equal(material?.program.pendingOperation?.status, "dispatching");
  assert.equal(
    material?.budget.effects["item.wood"]?.reserved,
    1,
  );
  await run.runtime.shutdown();
});

test("a dispatched unknown base call stops the interpreter and is not replayed", async () => {
  const ir = document(sequence(call("c1"), call("c2")));
  const run = await executeDerived(ir, {
    adapterOptions: {
      result: {
        ...completedResult("op"),
        status: "unknown",
        summary: "no receipt",
        consumedEffects: [],
        effectsKnown: false,
      },
    },
  });
  await waitForStatus(run.runtime, run.executionId, "unknown");
  assert.equal(run.adapter.invocations.length, 1);
  const material = await run.store.findByExecutionId(run.executionId);
  assert.equal(material?.report.calls.length, 1);
  assert.equal(material?.program.pendingOperation?.status, "dispatching");
  await run.runtime.shutdown();
});

const CHILD_REF = {
  namespace: "example.game",
  skillId: "child_report",
  version: "1.0.0",
  contentHash: "hash-child-report-1",
} as const;

function nestedDescription(
  childIr: SkillIrDocument,
  rootIr: SkillIrDocument,
): FixedExecutionDescription {
  const base = fixedDescription();
  const baseNode = base.nodes[0]!;
  const derivedNode = (
    ref: FixedExecutionDescription["root"],
    ir: SkillIrDocument,
  ): FixedExecutionNode => ({
    ref,
    kind: "derived",
    gameVersionRequirement: {
      type: "exact",
      scheme: "example.semver",
      value: "1.0.0",
    },
    versionMatch: { status: "compatible" },
    derived: {
      artifactId: `artifact.${ref.skillId}`,
      artifactVersion: "1.0.0",
      irSchemaVersion: 1,
      ir,
      maxDepth: 3,
      callSites: 1,
    },
  });
  const childNode = derivedNode(CHILD_REF, childIr);
  const rootNode = derivedNode(DERIVED_REF, rootIr);
  const nodes = [baseNode, childNode, rootNode];
  const { fingerprint: _fingerprint, ...body } = base;
  return sealDescription({
    ...body,
    root: DERIVED_REF,
    closureFingerprint: `sha256:${"f".repeat(64)}`,
    order: nodes.map((node) => node.ref),
    nodes,
    edges: [
      { from: DERIVED_REF, to: CHILD_REF },
      { from: CHILD_REF, to: BASE_REF },
    ],
    inputs: { value: 5 },
    budget: {
      request: {
        closureNodes: 3,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
        runtimeEnforcementRequired: true,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: 8,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
      },
    },
  });
}

function ifNode(
  condition: SkillCondition,
  callId: string,
): SkillIrNode {
  return {
    type: "if",
    condition,
    then: call(`${callId}Then`),
    else: call(`${callId}Else`),
    unknown: call(`${callId}Unknown`),
  };
}

test("condition evaluator handles all comparison and boolean branches", async () => {
  const missingCompare: SkillCondition = {
    op: "compare",
    cmp: "eq",
    left: inputRef("absent"),
    right: literal(1),
  };
  const present: SkillCondition = {
    op: "exists",
    value: inputRef("mode"),
  };
  const condition = (): SkillIrNode[] => [
    ifNode(
      {
        op: "and",
        values: [
          { op: "compare", cmp: "eq", left: literal(1), right: literal(1) },
          {
            op: "not",
            value: {
              op: "compare",
              cmp: "neq",
              left: literal(1),
              right: literal(1),
            },
          },
          { op: "compare", cmp: "lt", left: literal(1), right: literal(2) },
          { op: "compare", cmp: "lte", left: literal(2), right: literal(2) },
          { op: "compare", cmp: "gt", left: literal(2), right: literal(1) },
          { op: "compare", cmp: "gte", left: literal(2), right: literal(2) },
          present,
          { op: "not", value: { op: "exists", value: inputRef("absent") } },
          {
            op: "or",
            values: [
              { op: "compare", cmp: "eq", left: literal(1), right: literal(2) },
              {
                op: "compare",
                cmp: "lt",
                left: inputRef("mode"),
                right: literal("x"),
              },
              { op: "compare", cmp: "eq", left: literal(1), right: literal(1) },
            ],
          },
        ],
      },
      "all",
    ),
    ifNode(
      {
        op: "and",
        values: [
          { op: "compare", cmp: "eq", left: literal(1), right: literal(2) },
          { op: "compare", cmp: "eq", left: literal(1), right: literal(1) },
        ],
      },
      "andFalse",
    ),
    ifNode(
      {
        op: "or",
        values: [
          { op: "compare", cmp: "eq", left: literal(1), right: literal(2) },
          { op: "compare", cmp: "neq", left: literal(1), right: literal(1) },
        ],
      },
      "orFalse",
    ),
    ifNode(
      { op: "and", values: [missingCompare, present] },
      "andUnknown",
    ),
    ifNode(
      { op: "or", values: [missingCompare] },
      "orUnknown",
    ),
    ifNode({ op: "not", value: missingCompare }, "notUnknown"),
    ifNode(missingCompare, "missingCompare"),
  ];
  const run = await executeDerived(
    document(sequence(...condition())),
    { inputs: { mode: "go" } },
  );
  await waitForStatus(run.runtime, run.executionId, "completed");
  const material = await run.store.findByExecutionId(run.executionId);
  const paths = material?.report.calls.map((entry) => entry.path) ?? [];
  assert.deepEqual(paths, [
    "root/steps[0]/then",
    "root/steps[1]/else",
    "root/steps[2]/else",
    "root/steps[3]/unknown",
    "root/steps[4]/unknown",
    "root/steps[5]/unknown",
    "root/steps[6]/unknown",
  ]);
  await run.runtime.shutdown();
});

test("array paths resolve and missing call inputs fail before dispatch", async () => {
  const received: unknown[] = [];
  const ir = document(
    sequence(call("c1", { first: inputRef("items", "0", "id") })),
  );
  const run = await executeDerived(ir, {
    inputs: { items: [{ id: 7 }] },
    adapterOptions: {
      invoke: async (request) => {
        received.push(request.inputs.first);
        return completedResult(request.operationId);
      },
    },
  });
  await waitForStatus(run.runtime, run.executionId, "completed");
  assert.deepEqual(received, [7]);
  await run.runtime.shutdown();

  const missing = await executeDerived(
    document(sequence(call("c1", { first: inputRef("items", "9") }))),
    { inputs: { items: [{ id: 7 }] } },
  );
  const failed = await waitForStatus(
    missing.runtime,
    missing.executionId,
    "failed",
  );
  assert.equal(failed?.error?.code, "unresolved_value");
  assert.equal(missing.adapter.invocations.length, 0);
  await missing.runtime.shutdown();
});

test("a root output that cannot be resolved fails explicitly", async () => {
  const run = await executeDerived(
    document(sequence(call("c1")), { bad: inputRef("absent") }),
  );
  const failed = await waitForStatus(
    run.runtime,
    run.executionId,
    "failed",
  );
  assert.equal(failed?.error?.code, "unresolved_value");
  await run.runtime.shutdown();
});

test("a derived call runs the pinned child IR and records child identity", async () => {
  const childIr = document(
    callTo(BASE_REF, "childCall", { value: inputRef("value") }),
    { childOut: callRef("childCall", "gathered") },
  );
  const rootIr = document(
    sequence(
      callTo(CHILD_REF, "rootCall", { value: inputRef("value") }),
    ),
    { value: callRef("rootCall", "childOut") },
  );
  const run = await executeDerived(rootIr, {
    description: nestedDescription(childIr, rootIr),
  });
  await waitForStatus(run.runtime, run.executionId, "completed");
  const material = await run.store.findByExecutionId(run.executionId);
  assert.deepEqual(material?.report.output, { value: 1 });
  assert.equal(run.adapter.invocations.length, 1);
  assert.ok(
    material?.report.calls.some(
      (entry) => entry.kind === "derived" && entry.status === "derived",
    ),
  );
  assert.ok(
    material?.program.calls[`root/steps[0]`] !== undefined,
  );
  await run.runtime.shutdown();
});

test("an already recorded derived call is not duplicated on re-walk", async () => {
  const childIr = document(
    callTo(BASE_REF, "childCall", { value: inputRef("value") }),
    { childOut: callRef("childCall", "gathered") },
  );
  const rootIr = document(
    sequence(
      callTo(CHILD_REF, "rootCall", { value: inputRef("value") }),
    ),
    { value: callRef("rootCall", "childOut") },
  );
  const description = nestedDescription(childIr, rootIr);
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:derived-dedupe",
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  const material = {
    ...base,
    report: {
      ...base.report,
      calls: [
        {
          path: "root/steps[0]",
          callId: "rootCall",
          ref: CHILD_REF,
          kind: "derived" as const,
          status: "derived" as const,
          summary: "already recorded",
          evidence: [],
          consumedEffects: [],
        },
      ],
    },
  };
  const store = createInMemoryExecutionMaterialStore();
  await store.create(material);
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  await runtime.start({
    executionId: "exec-derived-dedupe",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-derived-dedupe", "completed");
  const stored = await store.findByExecutionId("exec-derived-dedupe");
  const derivedEntries = stored?.report.calls.filter(
    (entry) => entry.path === "root/steps[0]",
  );
  assert.equal(derivedEntries?.length, 1);
  assert.equal(derivedEntries?.[0]?.summary, "already recorded");
  assert.equal(stored?.report.calls.length, 2);
  assert.equal(adapter.invocations.length, 1);
  await runtime.shutdown();
});

function callTo(
  target: FixedExecutionDescription["root"],
  callId: string,
  inputs: Readonly<Record<string, SkillValueExpression>> = {},
): SkillIrNode {
  return { type: "call", callId, target, inputs };
}

test("cancellation stops the interpreter before or during a call", async () => {
  const pending = document(sequence(call("c1"), call("c2")));
  const aborted = await executeDerived(pending, {
    signal: AbortSignal.abort(),
  });
  const cancelled = await waitForStatus(
    aborted.runtime,
    aborted.executionId,
    "cancelled",
  );
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(aborted.adapter.invocations.length, 0);
  await aborted.runtime.shutdown();

  const running = await executeDerived(pending, {
    adapterOptions: {
      invoke: async (request) =>
        new Promise((resolve) => {
          const finish = (): void =>
            resolve({
              ...completedResult(request.operationId),
              status: "cancelled",
              summary: "cancelled by adapter",
              effectsKnown: true,
            });
          if (request.signal?.aborted === true) {
            finish();
            return;
          }
          request.signal?.addEventListener("abort", finish, { once: true });
        }),
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const cancelResult = await running.runtime.cancel(
    running.executionId,
    { requestId: "r1", reason: "stop" },
  );
  assert.equal(cancelResult.kind, "requested");
  await waitForStatus(running.runtime, running.executionId, "cancelled");
  await running.runtime.shutdown();
});

test("parking an unconfirmed nested call reports the remaining IR paths", async () => {
  const ir = document(sequence(call("c1"), call("c2"), call("c3")));
  const base = resumedMaterial(ir);
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const materialRef = base.materialRef;
  const material = {
    ...base,
    executionId: "exec-untried",
    program: {
      ...base.program,
      phase: "dispatching" as const,
      calls: {
        "root/steps[0]": {
          path: "root/steps[0]",
          callId: "c1",
          ref: BASE_REF,
          status: "completed" as const,
          output: { result: "oak" },
          summary: "completed",
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        },
      },
      pendingOperation: {
        path: "root/steps[1]",
        callId: "c2",
        ref: BASE_REF,
        operationId: "op-pending-b",
        implementation: IMPLEMENTATION,
        status: "dispatching" as const,
        preparedAt: 1_000,
      },
    },
    report: {
      ...base.report,
      executionId: "exec-untried",
      status: "running" as const,
    },
  };
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-untried",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "unknown");
  }
  const stored = await store.findByExecutionId("exec-untried");
  assert.deepEqual(stored?.report.untriedPaths, ["root/steps[2]"]);
  assert.equal(stored?.program.pendingOperation?.operationId, "op-pending-b");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("remainingUntriedPaths reports sequence, branch, repeat, and nested siblings", () => {
  const leaf = call("leaf");
  const nestedChild = document(sequence(call("n1"), call("n2"), call("n3")));
  const nestedRoot = document(sequence(call("nested")));
  const branch = document(
    {
      type: "if",
      condition: { op: "exists", value: literal("x") },
      then: sequence(call("t1"), call("t2")),
    },
  );
  const repeated = document({
    type: "repeat",
    maxIterations: 3,
    body: call("r"),
  });
  const each = document({
    type: "foreach",
    over: inputRef("items"),
    itemAs: "item",
    maxItems: 3,
    body: call("f"),
  });
  const cases: Array<{
    label: string;
    document: SkillIrDocument;
    path: string;
    resolve?: (node: Extract<SkillIrNode, { type: "call" }>) =>
      SkillIrDocument | null;
    expected: string[];
  }> = [
    {
      label: "sequence siblings",
      document: document(sequence(leaf, call("b"), call("c"))),
      path: "root/steps[0]",
      expected: ["root/steps[1]", "root/steps[2]"],
    },
    {
      label: "branch siblings",
      document: branch,
      path: "root/then/steps[0]",
      expected: ["root/then/steps[1]"],
    },
    {
      label: "repeat iterations",
      document: repeated,
      path: "root/body[i=0]",
      expected: ["root/body[i=1]", "root/body[i=2]"],
    },
    {
      label: "foreach body",
      document: each,
      path: "root/body[i=1]",
      expected: [],
    },
    {
      label: "nested derived call",
      document: nestedRoot,
      path: "root/steps[0]/call/steps[1]",
      resolve: () => nestedChild,
      expected: ["root/steps[0]/call/steps[2]"],
    },
    {
      label: "unresolvable nested call",
      document: nestedRoot,
      path: "root/steps[0]/call/steps[1]",
      expected: [],
    },
    {
      label: "foreign path",
      document: nestedRoot,
      path: "other/steps[0]",
      expected: [],
    },
    {
      label: "missing sequence child",
      document: document(sequence(leaf)),
      path: "root/steps[9]",
      expected: [],
    },
    {
      label: "invalid sequence segment",
      document: document(sequence(leaf)),
      path: "root/other",
      expected: [],
    },
    {
      label: "missing branch",
      document: branch,
      path: "root/else",
      expected: [],
    },
    {
      label: "invalid branch segment",
      document: branch,
      path: "root/other",
      expected: [],
    },
    {
      label: "invalid loop segment",
      document: repeated,
      path: "root/other",
      expected: [],
    },
    {
      label: "repeat body without index",
      document: repeated,
      path: "root/body",
      expected: ["root/body[i=1]", "root/body[i=2]"],
    },
    {
      label: "leaf node has no remaining paths",
      document: document(leaf),
      path: "root/steps[0]",
      expected: [],
    },
    {
      label: "nested resolver returns null",
      document: nestedRoot,
      path: "root/steps[0]/call/steps[1]",
      resolve: () => null,
      expected: [],
    },
  ];
  for (const entry of cases) {
    assert.deepEqual(
      remainingUntriedPaths(entry.document, entry.path, entry.resolve),
      entry.expected,
      entry.label,
    );
  }
});

test("a pending base root reports no untried derived paths", async () => {
  const { store } = await (async () => {
    const store = createInMemoryExecutionMaterialStore();
    const adapter = createFakeAdapter();
    const materialRef = deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: "origin:pending-base-root",
    });
    const base = createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: ORIGIN,
      description: fixedDescription(),
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    });
    await store.create(base);
    await store.update(
      {
        ...base,
        executionId: "exec-base-pending",
        version: 1,
        updatedAt: 1_000,
        program: {
          ...base.program,
          phase: "dispatching",
          pendingOperation: {
            path: "root",
            operationId: "op-base-pending",
            implementation: IMPLEMENTATION,
            status: "dispatching",
            preparedAt: 1_000,
          },
        },
        report: {
          ...base.report,
          executionId: "exec-base-pending",
          status: "running",
        },
      },
      0,
    );
    const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
    const outcome = await runtime.start({
      executionId: "exec-base-pending",
      materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    });
    assert.equal(outcome.kind, "accepted");
    if (outcome.kind === "accepted") {
      assert.equal(outcome.status, "unknown");
    }
    await runtime.shutdown();
    return { store };
  })();
  const stored = await store.findByExecutionId("exec-base-pending");
  assert.deepEqual(stored?.report.untriedPaths, []);
});

test("a pending nested derived call resolves remaining paths across closures", async () => {
  const childIr = document(sequence(call("n1"), call("n2"), call("n3")));
  const rootIr = document(
    sequence({
      type: "call",
      callId: "nested",
      target: NESTED_CHILD_REF,
      inputs: {},
    }),
  );
  const description = nestedIrFixedDescription(childIr, rootIr);
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:pending-nested",
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  await store.create(base);
  await store.update(
    {
      ...base,
      executionId: "exec-nested-pending",
      version: 1,
      updatedAt: 1_000,
      program: {
        ...base.program,
        phase: "dispatching",
        pendingOperation: {
          path: "root/steps[0]/call/steps[1]",
          operationId: "op-nested-pending",
          implementation: IMPLEMENTATION,
          status: "dispatching",
          preparedAt: 1_000,
        },
      },
      report: {
        ...base.report,
        executionId: "exec-nested-pending",
        status: "running",
      },
    },
    0,
  );
  const outcome = await runtime.start({
    executionId: "exec-nested-pending",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  const stored = await store.findByExecutionId("exec-nested-pending");
  assert.ok(
    stored?.report.untriedPaths.includes(
      "root/steps[0]/call/steps[2]",
    ),
  );
  await runtime.shutdown();
});

function executeOneShot(
  ids: readonly string[],
  invoke: NonNullable<FakeAdapterOptions["invoke"]>,
) {
  const ir = document({
    type: "sequence",
    onError: "continue",
    steps: ids.map((id) => call(id, { id: literal(id) })),
  });
  return executeDerived(ir, {
    description: irFixedDescription(ir, [BASE_REF], {
      root: { ...DERIVED_REF, namespace: SEQUENCE_NAMESPACE },
      maxCalls: ids.length,
    }),
    adapterOptions: { invoke },
  });
}

test("one-shot failure diagnostics leave no output placeholders in a tight succeeded section", async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `s${i + 1}`);
  const message = "denied " + "x".repeat(1_100);
  const { runtime, executionId } = await executeOneShot(
    ["fail", ...ids],
    async ({ operationId, inputs }) => inputs.id === "fail"
      ? {
          ...completedResult(operationId),
          status: "failed",
          summary: message,
          output: undefined,
          error: { code: "blocked", message },
        }
      : { ...completedResult(operationId, { written: true }), summary: "saved" },
  );
  const status = await waitForStatus(runtime, executionId, "failed");
  await runtime.shutdown();
  const text = status?.summary ?? "";
  assert.match(text, /failed \(1\/9\): \[fail: blocked: denied.*succeeded \(8\/9\):/);
  for (const id of ids) assert.ok(text.includes(`${id}: saved`), `missing ${id}: ${text}`);
  assert.doesNotMatch(text, /output=/);
});

test("one-shot receipts preserve readable diagnostics and compact outputs within the status budget", async () => {
  const long = "verified ".repeat(160) + "end of report";
  const readable = "checked ".repeat(18) + "sample complete";
  const cases = [
    {
      label: "a long summary and a small output fit together",
      count: 1,
      summary: long,
      output: { written: true },
      expected: `${long} output={"written":true}`,
    },
    {
      label: "a small output leaves the rest of the step for an oversized summary",
      count: 1,
      summary: "a".repeat(2_000),
      output: { written: true },
      // The 1,779-character share includes 24 characters for the space and output.
      expected: `${"a".repeat(1_752)}... output={"written":true}`,
    },
    {
      label: "eight steps keep each summary and the numeric fact after an oversized field",
      count: 8,
      summary: readable,
      output: { details: "x".repeat(1_300), total: 43 },
      expected: `${readable} output={"total":43} (+1 field omitted)`,
    },
    {
      label: "when both are large the diagnostic keeps 60% and the output keeps its id and count",
      count: 8,
      summary: "d".repeat(500),
      output: { details: "x".repeat(1_300), id: "q".repeat(58), total: 43 },
      // Of 216 characters, 129 go to the diagnostic including its ellipsis.
      expected: `${"d".repeat(126)}... output={"id":"${"q".repeat(58)}","total":43}`,
    },
  ];
  for (const { label, count, summary, output, expected } of cases) {
    const ids = Array.from({ length: count }, (_, i) => `s${i + 1}`);
    const { runtime, executionId } = await executeOneShot(ids, async ({ operationId }) => ({
      ...completedResult(operationId, output),
      summary,
    }));
    const status = await waitForStatus(runtime, executionId, "completed");
    await runtime.shutdown();
    const text = status?.summary ?? "";
    assert.ok(text.length <= 2_000, `${label}: ${text.length} characters`);
    for (const id of ids) {
      assert.ok(text.includes(`${id}: ${expected}`), `${label}, step ${id}: ${text}`);
    }
  }
});

test("one-shot steps with long ids cannot squeeze a neighboring output into a placeholder", async () => {
  const longIds = Array.from({ length: 11 }, (_, i) => `step_${i}`.padEnd(64, "x"));
  const summary = "s".repeat(75);
  const { runtime, executionId } = await executeOneShot(
    ["a", ...longIds],
    async ({ operationId, inputs }) => ({
      ...completedResult(operationId),
      summary: inputs.id === "a" ? summary : "checked ".repeat(40),
      output: inputs.id === longIds[0] ? undefined : { written: true },
    }),
  );
  const status = await waitForStatus(runtime, executionId, "completed");
  await runtime.shutdown();
  const text = status?.summary ?? "";
  assert.ok(text.includes(`a: ${summary} output={"written":true}`), text);
  assert.doesNotMatch(text, /output=\.{3}/);
  assert.equal(text.match(/output=/g)?.length, 1, text);
});

async function runningOneShotSummary(
  ids: readonly string[],
  invoke: NonNullable<FakeAdapterOptions["invoke"]>,
  terminal: "completed" | "failed" | "unknown" = "failed",
) {
  let entered!: () => void;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { runtime, executionId } = await executeOneShot([...ids, "pending"], async (request) => {
    if (request.inputs.id !== "pending") return invoke(request);
    entered();
    await gate;
    return completedResult(request.operationId);
  });
  await pending;
  const running = await runtime.getStatus(executionId);
  release();
  await waitForStatus(runtime, executionId, terminal);
  await runtime.shutdown();
  assert.equal(running?.status, "running");
  return running.summary;
}

test("running one-shot receipts keep complete failure reasons when they fit", async () => {
  const cases = [
    { label: "single failure", ids: ["attempt"], padding: 370, prior: "" },
    { label: "short success", ids: ["read", "attempt"], padding: 400, prior: "read completed: ready | " },
    { label: "unused success share", ids: ["read", "attempt"], padding: 970, prior: "read completed: ready | " },
    { label: "short failure", ids: ["check", "attempt"], padding: 970, prior: "check rejected: busy | " },
  ];
  for (const { label, ids, padding, prior } of cases) {
    const message = `resource limits: ${"x".repeat(padding)} base cost: 500 unity, 500 alloys`;
    const text = await runningOneShotSummary(ids, async ({ operationId, inputs }) => {
      const result = completedResult(operationId, { result: "raw-only" });
      if (inputs.id === "read") return { ...result, summary: "ready" };
      if (inputs.id === "check") return { ...result, status: "rejected", summary: "busy" };
      return {
        ...result,
        status: "failed",
        summary: `the game rejected the order: ${message}`,
        error: { code: "denied", message },
      };
    });
    assert.ok(text.endsWith(`Step receipts so far: ${prior}attempt failed: denied: ${message}`), `${label}: ${text}`);
    assert.ok(text.length <= 1_200, `${label}: ${text.length} characters`);
    assert.doesNotMatch(text, /raw-only|pending|the game rejected/, label);
  }
});

test("running one-shot receipts prioritize diagnostics in either step order under pressure", async () => {
  const read = "read".padEnd(64, "s");
  const attempt = "attempt".padEnd(64, "f");
  const failure = `${"d".repeat(470)} base cost: 500 unity, 500 alloys`;
  const cases = [
    {
      label: "failure fits after shortening a verbose success", ids: [read, attempt],
      result: { status: "failed", error: { code: "denied", message: failure } },
      expected: `failed: denied: ${failure}`, terminal: "failed",
    },
    {
      // The two 64-character ids leave 981 detail characters, so at least 589 go to the failure.
      label: "failure before success", ids: [attempt, read],
      result: { status: "failed" }, expected: `failed: ${"d".repeat(588)}`, terminal: "failed",
    },
    {
      label: "rejection without an error object", ids: [read, attempt],
      result: { status: "rejected" }, expected: `rejected: ${"d".repeat(587)}`, terminal: "failed",
    },
    {
      label: "unknown outcome", ids: [read, attempt],
      result: { status: "unknown" }, expected: `unknown: ${"d".repeat(587)}`, terminal: "unknown",
    },
    {
      label: "unconfirmed effects", ids: [read, attempt],
      result: { status: "completed", effectsKnown: false },
      expected: `completed (effects unconfirmed): ${"d".repeat(573)}`, terminal: "completed",
    },
  ] as const;
  for (const { label, ids, result, expected, terminal } of cases) {
    const text = await runningOneShotSummary(ids, async ({ operationId, inputs }) => ({
      ...completedResult(operationId, { result: "raw-only" }),
      ...(inputs.id === attempt ? result : {}),
      summary: inputs.id === attempt ? "d".repeat(600) : "s".repeat(500),
    }), terminal);
    assert.ok(text.includes(`${attempt} ${expected}`), `${label}: ${text}`);
    assert.ok(text.includes(`${read} completed: ${"s".repeat(350)}`), `${label}: ${text}`);
    assert.ok(text.length <= 1_200, `${label}: ${text.length} characters`);
    assert.doesNotMatch(text, /raw-only|pending/, label);
  }
});

test("a running 16-step one-shot receipt bounds long entries and omits separators for empty details", async () => {
  const longIds = Array.from({ length: 12 }, (_, i) => `step_${i}`.padEnd(64, "x"));
  const ids = ["empty", "blank", "attempt", ...longIds];
  const text = await runningOneShotSummary(ids, async ({ operationId, inputs }) => {
    const result = completedResult(operationId, { result: "raw-only" });
    if (inputs.id === "attempt") {
      return {
        ...result,
        status: "rejected",
        effectsKnown: false,
        error: { code: "denied", message: "limit reached" },
      };
    }
    return {
      ...result,
      summary: inputs.id === "empty" ? "" : inputs.id === "blank" ? "   " : "checked ".repeat(40),
    };
  });
  assert.ok(text.length <= 1_200, `running receipt has ${text.length} characters`);
  assert.match(text, /Step receipts so far: empty completed \| blank completed \| attempt rejected/);
  assert.match(text, /attempt rejected \(effects unconfirmed\): denied: limit reached/);
  assert.match(text, /step_0x+ completed: checked/);
  for (const id of longIds) {
    assert.ok(text.includes(`${id} completed`), `missing ${id}: ${text}`);
  }
  assert.doesNotMatch(text, /raw-only|pending/);
});

test("running one-shot receipts bound routine chatter and extreme label overflow", async () => {
  const chatterIds = ["observed", "attempt", "alpha", "beta", "gamma", "delta", "epsilon"];
  const chatter = await runningOneShotSummary(chatterIds, async ({ operationId, inputs }) => {
    const result = completedResult(operationId, { result: "raw-only" });
    if (inputs.id === "attempt") {
      return { ...result, status: "rejected", summary: "not admitted", error: { code: "denied", message: "required 3, available 2" } };
    }
    return { ...result, summary: "checked ".repeat(40) };
  });
  assert.ok(chatter.length <= 1_050, `routine chatter receipt should leave wrapper headroom, got ${chatter.length}`);
  assert.match(chatter, /attempt rejected: denied: required 3, available 2/);
  for (const id of chatterIds) {
    assert.ok(chatter.includes(`${id} `), `missing ${id}: ${chatter}`);
  }
  assert.doesNotMatch(chatter, /raw-only|pending/);

  const overflowIds = Array.from({ length: 16 }, (_, i) => `step_${i}`.padEnd(64, "x"));
  const overflow = await runningOneShotSummary(overflowIds, async ({ operationId }) => ({
    ...completedResult(operationId, { result: "raw-only" }),
    summary: "long observation ".repeat(60),
  }), "completed");
  assert.ok(overflow.length <= 1_200, `overflow receipt has ${overflow.length} characters`);
  assert.match(overflow, /step_0x+ completed \| step_1x+ completed/);
  assert.doesNotMatch(overflow, /long observation|raw-only|pending/);
});

test("multi-step sequence terminal summary deduplicates redundant error and summary text", async () => {
  const detail = "insufficient alloys; base cost: 500 unity, 500 alloys";
  const cases = [
    {
      label: "summary wraps error.message",
      error: { code: "denied", message: detail },
      summary: `the game rejected the order: ${detail}`,
      expected: `attempt: denied: the game rejected the order: ${detail}`,
      forbidden: " · ",
      repeatNeedle: detail,
    },
    {
      label: "error.message contains summary",
      error: { code: "denied", message: `cannot build Dyson Swarm: ${detail}` },
      summary: "cannot build Dyson Swarm",
      expected: `attempt: denied: cannot build Dyson Swarm: ${detail}`,
      forbidden: " · ",
      repeatNeedle: "cannot build Dyson Swarm",
    },
    {
      label: "error.message equals trimmed summary",
      error: { code: "denied", message: "  limit reached  " },
      summary: "limit reached",
      expected: "attempt: denied: limit reached",
      forbidden: " · ",
      repeatNeedle: "limit reached",
    },
    {
      label: "blank summary with error",
      error: { code: "denied", message: "limit reached" },
      summary: "   ",
      expected: "attempt: denied: limit reached",
      forbidden: " · ",
      repeatNeedle: "limit reached",
    },
    {
      label: "distinct summary preserved after middot",
      error: { code: "denied", message: "missing alloys" },
      summary: "build aborted at stage 2",
      expected: "attempt: denied: missing alloys · build aborted at stage 2",
      forbidden: undefined,
      repeatNeedle: "missing alloys",
    },
  ] as const;

  for (const entry of cases) {
    const { runtime, executionId } = await executeOneShot(
      ["probe", "attempt"],
      async ({ operationId, inputs }) => {
        const result = completedResult(operationId);
        if (inputs.id === "probe") return { ...result, summary: "surveyed ok" };
        const { output: _unused, ...withoutOutput } = result;
        return { ...withoutOutput, status: "rejected", summary: entry.summary, error: entry.error };
      },
    );
    const status = await waitForStatus(runtime, executionId, "failed");
    await runtime.shutdown();
    const text = status?.summary ?? "";
    const failedSection = text.slice(text.indexOf("failed (1/2):"));
    assert.ok(failedSection.includes(`[${entry.expected}]`), `${entry.label}: ${text}`);
    if (entry.forbidden !== undefined) {
      assert.ok(!failedSection.includes(entry.forbidden), `${entry.label}: ${failedSection}`);
    }
    const occurrences = failedSection.split(entry.repeatNeedle).length - 1;
    assert.equal(occurrences, 1, `${entry.label}: expected 1 occurrence in ${failedSection}`);
  }
});

test("multi-step sequence terminal summary allocates dynamic water-filling budgets and shows up to 12 steps", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly steps: ReadonlyArray<{ readonly id: string; readonly summary: string }>;
    readonly assertText: (text: string) => void;
  }> = [
    {
      label: "short prior step lets a 1400-char final observation summary fit verbatim inline",
      steps: [
        {
          id: "throw",
          summary:
            "use_item ender_eye observed eye_of_ender entityId=462666: bearing=193.4° S, outcome=dropped (dropEntityId=462670 at (823.58,88.00,-1426.82); landed on grass_block)",
        },
        {
          id: "obs",
          summary: `spatial.query (coverage): ${"b".repeat(1_360)} END_MARKER`,
        },
      ],
      assertText: (text) => {
        assert.ok(text.includes("bearing=193.4° S"), text);
        assert.ok(text.includes("outcome=dropped (dropEntityId=462670"), text);
        assert.ok(text.includes("END_MARKER"), text);
        assert.ok(!text.includes("..."), text);
      },
    },
    {
      label: "400-char diagnostic in step 1 with short step 2 fits verbatim without 200-char truncation",
      steps: [
        {
          id: "probe",
          summary: `diag_head ${"d".repeat(370)} DIAG_400_TAIL`,
        },
        {
          id: "confirm",
          summary: "confirmed ok",
        },
      ],
      assertText: (text) => {
        assert.ok(text.includes("DIAG_400_TAIL"), text);
        assert.ok(text.includes("confirm: confirmed ok"), text);
        assert.ok(!text.includes("..."), text);
      },
    },
    {
      label: "oversized prior and final steps cap final at 2400 chars and give remaining budget (>=800) to prior",
      steps: [
        { id: "throw", summary: "a".repeat(2_500) },
        { id: "obs", summary: "x".repeat(3_000) },
      ],
      assertText: (text) => {
        assert.ok(text.includes(`throw: ${"a".repeat(1_500)}`), text);
        assert.ok(text.includes(`obs: ${"x".repeat(2_397)}...`), text);
        assert.ok(!text.includes("x".repeat(2_401)), text);
      },
    },
    {
      label: "water-filling preserves short steps verbatim, respects 800-char soft floor for priors, and gives remaining budget to final",
      steps: [
        { id: "s1", summary: "short_one_ok" },
        { id: "s2", summary: "short_two_ok" },
        { id: "s3", summary: "p".repeat(1_800) },
        { id: "s4", summary: "q".repeat(1_800) },
        { id: "s5", summary: "f".repeat(2_200) },
      ],
      assertText: (text) => {
        assert.ok(text.includes("s1: short_one_ok; s2: short_two_ok;"), text);
        assert.ok(text.includes(`s3: ${"p".repeat(797)}`), text);
        assert.ok(text.includes(`s4: ${"q".repeat(797)}`), text);
        assert.ok(text.includes(`s5: ${"f".repeat(1_800)}`), text);
      },
    },
    {
      label: "many oversized steps split budget evenly when 800-char floor exceeds total budget",
      steps: Array.from({ length: 6 }, (_, idx) => ({
        id: `m${idx + 1}`,
        summary: String(idx + 1).repeat(1_000),
      })),
      assertText: (text) => {
        for (let idx = 1; idx <= 6; idx += 1) {
          assert.ok(
            text.includes(`m${idx}: ${String(idx).repeat(600)}`),
            `step m${idx} should receive even share: ${text}`,
          );
          assert.ok(
            !text.includes(String(idx).repeat(700)),
            `step m${idx} should stay bounded by even share: ${text}`,
          );
        }
      },
    },
    {
      label: "oversized prior steps with a short final step preserve the short final verbatim and split remaining budget evenly",
      steps: [
        { id: "p1", summary: "u".repeat(2_500) },
        { id: "p2", summary: "v".repeat(2_500) },
        { id: "end", summary: "done_short" },
      ],
      assertText: (text) => {
        assert.ok(text.includes("end: done_short]"), text);
        assert.ok(text.includes(`p1: ${"u".repeat(1_850)}`), text);
        assert.ok(text.includes(`p2: ${"v".repeat(1_850)}`), text);
      },
    },
    {
      label: "12 steps all render without overflow suffix",
      steps: Array.from({ length: 12 }, (_, idx) => ({
        id: `s${idx + 1}`,
        summary: `ok_${idx + 1}`,
      })),
      assertText: (text) => {
        assert.ok(text.includes("s1: ok_1"), text);
        assert.ok(text.includes("s12: ok_12"), text);
        assert.ok(!text.includes(" more"), text);
      },
    },
    {
      label: "13 steps show first 12 and append +1 more",
      steps: Array.from({ length: 13 }, (_, idx) => ({
        id: `s${idx + 1}`,
        summary: `ok_${idx + 1}`,
      })),
      assertText: (text) => {
        assert.ok(text.includes("s12: ok_12"), text);
        assert.ok(!text.includes("s13: ok_13"), text);
        assert.ok(text.includes("+1 more]"), text);
      },
    },
  ];

  for (const entry of cases) {
    let calls = 0;
    const ir = document(sequence(...entry.steps.map((step) => call(step.id))));
    const { runtime, executionId } = await executeDerived(ir, {
      maxCalls: Math.max(8, entry.steps.length),
      adapterOptions: {
        invoke: async (request) => {
          const current = entry.steps[calls]!;
          calls += 1;
          return {
            ...completedResult(request.operationId),
            summary: current.summary,
          };
        },
      },
    });
    const done = await waitForStatus(runtime, executionId, "completed");
    entry.assertText(done?.summary ?? "");
    await runtime.shutdown();
  }
});

test("optimistic sequence preserves failed diagnostics before succeeded steps with priority budget", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly steps: ReadonlyArray<{
      readonly id: string;
      readonly failed: boolean;
      readonly summary: string;
    }>;
    readonly assertText: (text: string) => void;
  }> = [
    {
      label: "4 long completed steps and 2 detailed failed steps keep failed first and preserve both failure tails",
      steps: [
        { id: "ok1", failed: false, summary: `done1 ${"c".repeat(950)} OK1_END` },
        { id: "ok2", failed: false, summary: `done2 ${"c".repeat(950)} OK2_END` },
        { id: "fail1", failed: true, summary: `err1 ${"e".repeat(860)} FAIL_TAIL_1` },
        { id: "ok3", failed: false, summary: `done3 ${"c".repeat(950)} OK3_END` },
        { id: "ok4", failed: false, summary: `done4 ${"c".repeat(950)} OK4_END` },
        { id: "fail2", failed: true, summary: `err2 ${"f".repeat(860)} FAIL_TAIL_2` },
      ],
      assertText: (text) => {
        const failedPos = text.indexOf("failed (2/6):");
        const succeededPos = text.indexOf("succeeded (4/6):");
        assert.ok(failedPos >= 0, `missing failed section: ${text}`);
        assert.ok(succeededPos > failedPos, `failed must precede succeeded: ${text}`);
        assert.ok(text.includes("FAIL_TAIL_1"), `missing fail1 tail: ${text}`);
        assert.ok(text.includes("FAIL_TAIL_2"), `missing fail2 tail: ${text}`);
        assert.ok(text.includes("ok1: done1"), `missing succeeded summary: ${text}`);
      },
    },
    {
      label: "small succeeded section lets large failed steps expand beyond 60% to preserve full diagnostics",
      steps: [
        { id: "ok1", failed: false, summary: "short_ok_1" },
        { id: "ok2", failed: false, summary: "short_ok_2" },
        { id: "fail1", failed: true, summary: `big_err1 ${"e".repeat(1_550)} BIG_FAIL_1` },
        { id: "fail2", failed: true, summary: `big_err2 ${"f".repeat(1_550)} BIG_FAIL_2` },
      ],
      assertText: (text) => {
        const failedPos = text.indexOf("failed (2/4):");
        const succeededPos = text.indexOf("succeeded (2/4):");
        assert.ok(failedPos >= 0 && succeededPos > failedPos, text);
        assert.ok(text.includes("BIG_FAIL_1"), text);
        assert.ok(text.includes("BIG_FAIL_2"), text);
        assert.ok(text.includes("ok1: short_ok_1; ok2: short_ok_2"), text);
      },
    },
    {
      label: "all failed steps report failed section without succeeded section",
      steps: [
        { id: "fail1", failed: true, summary: "first failure reason" },
        { id: "fail2", failed: true, summary: "second failure reason" },
      ],
      assertText: (text) => {
        assert.ok(text.includes("failed (2/2):"), text);
        assert.ok(text.includes("first failure reason"), text);
        assert.ok(text.includes("second failure reason"), text);
        assert.ok(!text.includes("succeeded ("), text);
      },
    },
  ];

  for (const entry of cases) {
    let calls = 0;
    const ir = document({
      type: "sequence",
      onError: "continue",
      steps: entry.steps.map((step) => call(step.id)),
    });
    const { runtime, executionId } = await executeDerived(ir, {
      maxCalls: Math.max(8, entry.steps.length),
      adapterOptions: {
        invoke: async (request) => {
          const current = entry.steps[calls]!;
          calls += 1;
          if (current.failed) {
            return {
              operationId: request.operationId,
              status: "failed",
              summary: current.summary,
              observedAt: 1_000,
              evidence: [],
              consumedEffects: [],
              effectsKnown: true,
              error: { code: "step_failed", message: current.summary },
            };
          }
          return {
            ...completedResult(request.operationId),
            summary: current.summary,
          };
        },
      },
    });
    const failedStatus = await waitForStatus(runtime, executionId, "failed");
    entry.assertText(failedStatus?.summary ?? "");
    await runtime.shutdown();
  }
});

test("sequence with onError=continue runs remaining independent steps, aggregates succeeded/failed counts, and still halts on cancel or precondition stop", async () => {
  // 1. Failing middle step does not halt subsequent independent step; terminal summary reports succeeded & failed.
  let callIndex = 0;
  const continueIr = document({
    type: "sequence",
    onError: "continue",
    steps: [call("s1"), call("s2"), call("s3")],
  });
  const optimisticRun = await executeDerived(continueIr, {
    adapterOptions: {
      invoke: async (request) => {
        callIndex += 1;
        if (callIndex === 2) {
          return {
            operationId: request.operationId,
            status: "failed",
            summary: "s2 rejected",
            observedAt: 1_000,
            evidence: [],
            consumedEffects: [],
            effectsKnown: true,
            error: { code: "step_failed", message: "s2 rejected" },
          };
        }
        return {
          ...completedResult(request.operationId),
          summary: `s${callIndex} ok`,
        };
      },
    },
  });
  const failedStatus = await waitForStatus(
    optimisticRun.runtime,
    optimisticRun.executionId,
    "failed"
  );
  assert.equal(callIndex, 3);
  assert.match(failedStatus?.summary ?? "", /succeeded \(2\/3\)/);
  assert.match(failedStatus?.summary ?? "", /failed \(1\/3\)/);
  await optimisticRun.runtime.shutdown();

  // 2. Explicit precondition false (stop=true) still halts remaining steps even when onError=continue.
  const stopIr = document({
    type: "sequence",
    onError: "continue",
    steps: [
      {
        type: "if",
        condition: {
          op: "compare",
          cmp: "eq",
          left: literal(1),
          right: literal(2),
        },
        then: call("c1"),
        onFalse: "stop",
        onUnknown: "continue",
      },
      call("c2"),
    ],
  });
  const stoppedRun = await executeDerived(stopIr);
  const stoppedStatus = await waitForStatus(
    stoppedRun.runtime,
    stoppedRun.executionId,
    "completed"
  );
  assert.equal(stoppedStatus?.completeness, "complete");
  assert.equal(stoppedRun.adapter.invocations.length, 0);
  await stoppedRun.runtime.shutdown();

  // 3. Cancellation halts immediately even when onError=continue (does not dispatch later steps).
  let cancelDispatches = 0;
  let enterStep1!: () => void;
  const step1Entered = new Promise<void>((resolve) => {
    enterStep1 = resolve;
  });
  let releaseStep1!: () => void;
  const step1Gate = new Promise<void>((resolve) => {
    releaseStep1 = resolve;
  });
  const cancelContinueIr = document({
    type: "sequence",
    onError: "continue",
    steps: [call("s1"), call("s2")],
  });
  const cancelledRun = await executeDerived(cancelContinueIr, {
    adapterOptions: {
      invoke: async (request) => {
        cancelDispatches += 1;
        if (cancelDispatches === 1) {
          enterStep1();
          await step1Gate;
          return {
            operationId: request.operationId,
            status: "cancelled",
            summary: "cancelled during s1",
            observedAt: 1_000,
            evidence: [],
            consumedEffects: [],
            effectsKnown: true,
          };
        }
        return completedResult(request.operationId);
      },
    },
  });
  await step1Entered;
  const cancelResult = await cancelledRun.runtime.cancel(
    cancelledRun.executionId,
    { requestId: "cancel-continue-seq", reason: "operator cancel" }
  );
  assert.equal(cancelResult.kind, "requested");
  releaseStep1();
  const cancelledStatus = await waitForStatus(
    cancelledRun.runtime,
    cancelledRun.executionId,
    "cancelled"
  );
  assert.equal(cancelledStatus?.status, "cancelled");
  assert.equal(cancelDispatches, 1);
  await cancelledRun.runtime.shutdown();
});

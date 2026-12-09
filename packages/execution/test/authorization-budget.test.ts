import assert from "node:assert/strict";
import test from "node:test";

import type {
  SkillIrDocument,
  SkillIrNode,
  SkillValueExpression,
} from "@ludensagent/capabilities/ir/types";
import type { FixedExecutionDescription } from "@ludensagent/capabilities/resolution/fixed-description";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type {
  AdapterEffectDeclaration,
  SkillGrantAuthority,
  SkillGrantCheck,
} from "@ludensagent/execution";
import {
  BASE_REF,
  NESTED_CHILD_REF,
  allowAllGrants,
  completedResult,
  createFakeAdapter,
  environment,
  irFixedDescription,
  nestedIrFixedDescription,
  waitForStatus,
} from "./helpers.ts";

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

function call(
  callId: string,
  inputs: Readonly<Record<string, SkillValueExpression>> = {},
): SkillIrNode {
  return { type: "call", callId, target: BASE_REF, inputs };
}

function sequence(...steps: SkillIrNode[]): SkillIrNode {
  return { type: "sequence", steps };
}

function document(root: SkillIrNode): SkillIrDocument {
  return { format: "ludens.skill-ir", schemaVersion: 1, root, outputs: {} };
}

async function execute(
  description: FixedExecutionDescription,
  options: {
    readonly grant?: SkillGrantAuthority;
    readonly adapterOptions?: Parameters<typeof createFakeAdapter>[0];
    readonly effectLimits?: readonly AdapterEffectDeclaration[];
  } = {},
) {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter(options.adapterOptions);
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:authorization",
  });
  await store.create(
    createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: ORIGIN,
      description,
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    }),
  );
  const executionId = "exec-authorization";
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: options.grant ?? allowAllGrants,
    ...(options.effectLimits === undefined
      ? {}
      : { effectLimits: options.effectLimits }),
  });
  return { runtime, store, adapter, executionId };
}

function operationAuthority(
  decide: (check: SkillGrantCheck) => boolean,
  effectLimits?: readonly AdapterEffectDeclaration[],
): SkillGrantAuthority {
  return {
    async check(request) {
      if (request.operation === undefined) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
          ...(effectLimits === undefined ? {} : { effectLimits }),
        };
      }
      return decide(request)
        ? {
            allowed: true,
            grantRef: request.grantRef,
            allowedNamespaces: [request.operation.namespace],
            ...(effectLimits === undefined ? {} : { effectLimits }),
          }
        : {
            allowed: false,
            code: "revoked",
            reason: "the action grant was revoked",
          };
    },
  };
}

test("a grant revoked between actions stops the next dispatch", async () => {
  const ir = document(
    sequence(
      call("c1", { step: literal(1) }),
      call("c2", { step: literal(2) }),
    ),
  );
  const run = await execute(irFixedDescription(ir), {
    grant: operationAuthority(
      (check) => check.operation?.inputs.step === 1,
    ),
  });
  const status = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(status?.error?.code, "permission_denied");
  assert.equal(run.adapter.invocations.length, 1);
  const material = await run.store.findByExecutionId(run.executionId);
  assert.equal(material?.budget.calls, 1);
  assert.equal(material?.report.calls.length, 1);
  await run.runtime.shutdown();
});

test("a child call cannot bypass the per-action grant", async () => {
  const baseChildIr = document(
    { type: "call", callId: "childCall", target: BASE_REF, inputs: {} },
  );
  const rootIr = document(
    sequence({
      type: "call",
      callId: "rootCall",
      target: NESTED_CHILD_REF,
      inputs: {},
    }),
  );
  const run = await execute(
    nestedIrFixedDescription(baseChildIr, rootIr),
    {
      grant: operationAuthority(() => false),
    },
  );
  const status = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(status?.error?.code, "permission_denied");
  assert.equal(run.adapter.invocations.length, 0);
  const material = await run.store.findByExecutionId(run.executionId);
  // The derived call itself was entered; its denied base action was not.
  assert.equal(material?.budget.calls, 1);
  assert.equal(material?.report.calls.length, 1);
  assert.equal(material?.report.calls[0]?.kind, "derived");
  assert.equal(material?.report.calls[0]?.status, "failed");
  await run.runtime.shutdown();
});

test("nested calls share the parent call and depth budgets", async () => {
  const baseChildIr = document(
    { type: "call", callId: "childCall", target: BASE_REF, inputs: {} },
  );
  const rootIr = document(
    sequence({
      type: "call",
      callId: "rootCall",
      target: NESTED_CHILD_REF,
      inputs: {},
    }),
  );
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly options: Parameters<typeof nestedIrFixedDescription>[2];
  }> = [
    { label: "call budget", options: { maxCalls: 1 } },
    { label: "depth budget", options: { maxDepth: 0 } },
  ];
  for (const entry of cases) {
    const run = await execute(
      nestedIrFixedDescription(baseChildIr, rootIr, entry.options),
      { grant: allowAllGrants },
    );
    const status = await waitForStatus(
      run.runtime,
      run.executionId,
      "failed",
    );
    assert.equal(status?.error?.code, "budget_exhausted", entry.label);
    assert.equal(run.adapter.invocations.length, 0, entry.label);
    const material = await run.store.findByExecutionId(run.executionId);
    assert.equal(material?.budget.calls, 1, entry.label);
    assert.equal(material?.report.calls.length, 1, entry.label);
    await run.runtime.shutdown();
  }
});

test("a child cannot widen the action namespace beyond the grant", async () => {
  const otherRef = {
    namespace: "other.game",
    skillId: "gather",
    version: "1.0.0",
    contentHash: "hash-other-gather",
  } as const;
  const childIr = document(
    { type: "call", callId: "childCall", target: otherRef, inputs: {} },
  );
  const rootIr = document(
    sequence({
      type: "call",
      callId: "rootCall",
      target: NESTED_CHILD_REF,
      inputs: {},
    }),
  );
  const description = nestedIrFixedDescription(childIr, rootIr, {
    baseRefs: [BASE_REF, otherRef],
  });
  const run = await execute(description, {
    grant: {
      async check(request) {
        if (request.operation === undefined) {
          return {
            allowed: true,
            grantRef: request.grantRef,
            allowedNamespaces: [...request.requiredNamespaces],
          };
        }
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [BASE_REF.namespace],
        };
      },
    },
  });
  const status = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(status?.error?.code, "permission_denied");
  assert.equal(run.adapter.invocations.length, 0);
  await run.runtime.shutdown();
});

test("a rejected action releases its effect reservation", async () => {
  const run = await execute(irFixedDescription(document(call("c1"))), {
    adapterOptions: {
      effects: [{ effectKey: "item.wood", amount: 1 }],
      reserveEffect: async () => ({ kind: "reserved" }),
      result: {
        ...completedResult("op"),
        status: "rejected",
        summary: "target refused",
        consumedEffects: [],
        effectsKnown: true,
        error: { code: "refused", message: "target refused" },
      },
      settleEffect: async () => undefined,
    },
  });
  const status = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(status?.error?.code, "refused");
  const material = await run.store.findByExecutionId(run.executionId);
  assert.equal(material?.budget.calls, 1);
  assert.deepEqual(material?.budget.effects["item.wood"], {
    reserved: 0,
    consumed: 0,
  });
  assert.equal(material?.report.calls.length, 1);
  assert.equal(material?.report.calls[0]?.status, "rejected");
  await run.runtime.shutdown();
});

test("a per-action effect cap can shrink during execution", async () => {
  const ir = document(sequence(call("c1"), call("c2")));
  const run = await execute(irFixedDescription(ir), {
    grant: {
      async check(request) {
        if (request.operation === undefined) {
          return {
            allowed: true,
            grantRef: request.grantRef,
            allowedNamespaces: [...request.requiredNamespaces],
            effectLimits: [{ effectKey: "item.wood", amount: 10 }],
          };
        }
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [request.operation.namespace],
          effectLimits: [{ effectKey: "item.wood", amount: 1 }],
        };
      },
    },
    adapterOptions: {
      effects: [{ effectKey: "item.wood", amount: 1 }],
      result: {
        ...completedResult("op"),
        consumedEffects: [{ effectKey: "item.wood", amount: 1 }],
        effectsKnown: true,
      },
    },
    effectLimits: [{ effectKey: "item.wood", amount: 10 }],
  });
  const status = await waitForStatus(run.runtime, run.executionId, "failed");
  assert.equal(status?.error?.code, "effect_budget_exhausted");
  assert.equal(run.adapter.invocations.length, 1);
  await run.runtime.shutdown();
});

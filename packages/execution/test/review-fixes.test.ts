import assert from "node:assert/strict";
import test from "node:test";

import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
} from "@ludens/execution";
import type {
  AdapterEffectDeclaration,
  ExecutionMaterial,
  ExecutionMaterialStore,
  SkillGrantAuthority,
} from "@ludens/execution";
import { SkillExecutionError } from "@ludens/execution";
import {
  IMPLEMENTATION,
  allowAllGrants,
  completedResult,
  createFakeAdapter,
  environment,
  fixedDescription,
  waitForStatus,
} from "./helpers.ts";

const SESSION = "session-1";
const ORIGIN = {
  sessionId: SESSION,
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
} as const;

function makeMaterial(input?: {
  readonly idempotencyKey?: string;
  readonly description?: ReturnType<typeof fixedDescription>;
  readonly effects?: readonly AdapterEffectDeclaration[];
  readonly executionId?: string;
  readonly pendingOperation?: boolean;
  readonly existingCallReport?: boolean;
  readonly reservedEffects?: Readonly<
    Record<string, { reserved: number; consumed: number }>
  >;
}): ExecutionMaterial {
  const adapter = createFakeAdapter();
  const base = createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: input?.idempotencyKey ?? "origin:review",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description: input?.description ?? fixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  return {
    ...base,
    ...(input?.reservedEffects === undefined
      ? {}
      : {
          budget: { ...base.budget, effects: input.reservedEffects },
        }),
    ...(input?.existingCallReport === true
      ? {
          report: {
            ...base.report,
            calls: [
              {
                path: "root",
                callId: "root",
                ref: base.description.root,
                kind: "base" as const,
                status: "completed" as const,
                operationId: "op-reconcile",
                summary: "already recorded",
                observedAt: 1_000,
                evidence: [],
                consumedEffects: [],
              },
            ],
          },
        }
      : {}),
    ...(input?.executionId === undefined
      ? {}
      : { executionId: input.executionId }),
    ...(input?.pendingOperation === true
      ? {
          program: {
            ...base.program,
            phase: "dispatching" as const,
            pendingOperation: {
              path: "root",
              operationId: "op-reconcile",
              implementation: IMPLEMENTATION,
              status: "dispatching" as const,
              preparedAt: 1_000,
            },
          },
        }
      : {}),
  };
}

function fixture() {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  return { store, runtime };
}

test("Adapter unavailability is reported distinctly during admission", async () => {
  const cases = [
    {
      label: "environment unavailable",
      adapter: createFakeAdapter({
        environmentError: new Error("socket closed"),
      }),
    },
    {
      label: "implementation lookup unavailable",
      adapter: createFakeAdapter({
        implementationError: new Error("registry offline"),
      }),
    },
  ];
  for (const entry of cases) {
    const { store, runtime } = fixture();
    const material = makeMaterial();
    await store.create(material);
    const outcome = await runtime.start({
      executionId: "exec-unavailable",
      materialRef: material.materialRef,
      adapter: entry.adapter.port,
      grantAuthority: allowAllGrants,
    });
    assert.equal(outcome.kind, "rejected", entry.label);
    if (outcome.kind === "rejected") {
      assert.equal(outcome.code, "adapter_unavailable", entry.label);
    }
    await runtime.shutdown();
  }
});

test("an unsupported interpreter backend is rejected before dispatch", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const wrongInterpreter = {
    ...makeMaterial({ idempotencyKey: "origin:backend" }),
    interpreterVersion: "future-backend",
  };
  await store.create(wrongInterpreter);
  const second = await runtime.start({
    executionId: "exec-backend",
    materialRef: wrongInterpreter.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(second.kind, "rejected");
  if (second.kind === "rejected") {
    assert.equal(second.code, "unsupported_schema");
  }
  await runtime.shutdown();
});

test("every base action is gated even without declared effects", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const operationDenied: SkillGrantAuthority = {
    async check(request) {
      if (request.operation !== undefined) {
        return {
          allowed: false,
          code: "target_denied",
          reason: "the target is outside the grant",
        };
      }
      return {
        allowed: true,
        grantRef: request.grantRef,
        allowedNamespaces: [...request.requiredNamespaces],
      };
    },
  };
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-target",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: operationDenied,
  });
  const status = await waitForStatus(runtime, "exec-target", "failed");
  assert.equal(status?.error?.code, "permission_denied");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("per-operation effect grants narrow the caller cap instead of widening it", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 2 }],
  });
  const broadGrant: SkillGrantAuthority = {
    async check(request) {
      return {
        allowed: true,
        grantRef: request.grantRef,
        allowedNamespaces: [...request.requiredNamespaces],
        effectLimits: [{ effectKey: "item.wood", amount: 10 }],
      };
    },
  };
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-narrow",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: broadGrant,
    effectLimits: [{ effectKey: "item.wood", amount: 1 }],
  });
  const status = await waitForStatus(runtime, "exec-narrow", "failed");
  assert.equal(status?.error?.code, "effect_budget_exhausted");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("effect enforcement level is recorded as strict, estimated, or none", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly adapterOptions: Parameters<typeof createFakeAdapter>[0];
    readonly expected: "none" | "estimated" | "strict";
  }> = [
    {
      label: "no declared effects",
      adapterOptions: {},
      expected: "none",
    },
    {
      label: "declared without Adapter reservation",
      adapterOptions: { effects: [{ effectKey: "item.wood", amount: 1 }] },
      expected: "estimated",
    },
    {
      label: "Adapter reservation unavailable",
      adapterOptions: {
        effects: [{ effectKey: "item.wood", amount: 1 }],
        reserveEffect: async () => ({ kind: "unsupported", reason: "adapter" }),
      },
      expected: "estimated",
    },
    {
      label: "Adapter reservation accepted",
      adapterOptions: {
        effects: [{ effectKey: "item.wood", amount: 1 }],
        reserveEffect: async () => ({ kind: "reserved" }),
      },
      expected: "strict",
    },
  ];
  for (const entry of cases) {
    const { store, runtime } = fixture();
    const adapter = createFakeAdapter(entry.adapterOptions);
    const material = makeMaterial();
    await store.create(material);
    await runtime.start({
      executionId: "exec-enforcement",
      materialRef: material.materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    });
    await waitForStatus(runtime, "exec-enforcement", "completed");
    const stored = await store.findByExecutionId("exec-enforcement");
    assert.equal(stored?.report.effectEnforcement, entry.expected, entry.label);
    await runtime.shutdown();
  }
});

test("a cancelled operation with an unknown effect boundary stays unknown", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    invoke: async (request) => ({
      operationId: request.operationId,
      status: "cancelled",
      summary: "stop unconfirmed",
      observedAt: 1_000,
      evidence: [],
      consumedEffects: [],
      effectsKnown: false,
    }),
  });
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-cancel-unknown",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(
    runtime,
    "exec-cancel-unknown",
    "unknown",
  );
  assert.equal(status?.error?.code, "operation_unknown");
  await runtime.shutdown();
});

test("Adapter domain validation results are recorded separately from effects", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    validate: async () => ({
      valid: false,
      summary: "observed output does not match the declared result",
      evidence: [
        { ref: "validation:1", kind: "domain", observedAt: 1_000 },
      ],
    }),
  });
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-validation",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-validation", "completed");
  const stored = await store.findByExecutionId("exec-validation");
  assert.equal(stored?.report.domainValidations.length, 1);
  assert.equal(stored?.report.domainValidations[0]?.valid, false);
  assert.deepEqual(stored?.report.observedEffects, []);
  assert.equal(stored?.report.effectEnforcement, "none");
  await runtime.shutdown();
});

test("a dispatched operation is reconciled from the Adapter without replay", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: {
        ...completedResult(operationId),
        consumedEffects: [],
      },
    }),
  });
  const material = makeMaterial({
    executionId: "exec-reconcile",
    pendingOperation: true,
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "completed");
  }
  assert.equal(adapter.invocations.length, 0);
  const stored = await store.findByExecutionId("exec-reconcile");
  assert.equal(stored?.program.pendingOperation, undefined);
  assert.equal(stored?.report.calls.length, 1);
  assert.equal(stored?.report.calls[0]?.operationId, "op-reconcile");
  await runtime.shutdown();
});

test("an unknown Adapter reconciliation keeps the operation parked as unknown", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    getOperationStatus: async () => ({
      status: "unknown",
      reason: "no receipt",
    }),
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-unknown",
    pendingOperation: true,
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile-unknown",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "unknown");
  }
  assert.equal(adapter.invocations.length, 0);
  const stored = await store.findByExecutionId("exec-reconcile-unknown");
  assert.equal(stored?.program.pendingOperation?.status, "dispatching");
  await runtime.shutdown();
});

test("reconciliation settles reserved effects through the Adapter", async () => {
  const { store, runtime } = fixture();
  const settlements: string[] = [];
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: {
        ...completedResult(operationId),
        consumedEffects: [{ effectKey: "item.wood", amount: 1 }],
        effectsKnown: true,
      },
    }),
    settleEffect: async (request) => {
      settlements.push(request.operationId);
    },
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-effects",
    pendingOperation: true,
    reservedEffects: { "item.wood": { reserved: 2, consumed: 0 } },
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile-effects",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "completed");
  }
  assert.deepEqual(settlements, ["op-reconcile"]);
  const stored = await store.findByExecutionId("exec-reconcile-effects");
  assert.deepEqual(stored?.budget.effects["item.wood"], {
    reserved: 0,
    consumed: 1,
  });
  await runtime.shutdown();
});

test("reconciliation records the result even if Adapter settlement fails", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: {
        ...completedResult(operationId),
        consumedEffects: [{ effectKey: "item.wood", amount: 1 }],
      },
    }),
    settleEffect: async () => {
      throw new Error("settle failed");
    },
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-settle-error",
    pendingOperation: true,
    reservedEffects: { "item.wood": { reserved: 2, consumed: 0 } },
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile-settle-error",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "completed");
  }
  await runtime.shutdown();
});

test("a reconciliation store failure leaves the operation unknown", async () => {
  const base = createInMemoryExecutionMaterialStore();
  const failing: ExecutionMaterialStore = {
    ...base,
    async update() {
      throw new Error("store down");
    },
  };
  const runtime = createSkillExecutionRuntime({
    store: failing,
    clock: () => 2_000,
  });
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: completedResult(operationId),
    }),
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-store-error",
    pendingOperation: true,
  });
  await base.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile-store-error",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "unknown");
  }
  await runtime.shutdown();
  assert.equal(
    new SkillExecutionError("invalid_input", "x", {
      cause: new Error("cause"),
    }).cause instanceof Error,
    true,
  );
});

test("a failed reconciliation lookup keeps the operation unknown without replay", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    getOperationStatus: async () => {
      throw new Error("adapter down");
    },
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-error",
    pendingOperation: true,
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile-error",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "unknown");
  }
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("a reconciled cancellation without a known effect boundary stays unknown", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: {
        operationId,
        status: "cancelled",
        summary: "stop unconfirmed",
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: false,
      },
    }),
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-cancelled",
    pendingOperation: true,
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile-cancelled",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "unknown");
  }
  await runtime.shutdown();
});

test("an action whose namespace is withdrawn is denied before dispatch", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const namespaceWithdrawn: SkillGrantAuthority = {
    async check(request) {
      return {
        allowed: true,
        grantRef: request.grantRef,
        allowedNamespaces:
          request.operation === undefined
            ? [...request.requiredNamespaces]
            : [],
      };
    },
  };
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-namespace",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: namespaceWithdrawn,
  });
  const status = await waitForStatus(runtime, "exec-namespace", "failed");
  assert.equal(status?.error?.code, "permission_denied");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("reconciliation does not duplicate an already recorded call report", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: completedResult(operationId),
    }),
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-recorded",
    pendingOperation: true,
    existingCallReport: true,
  });
  await store.create(material);
  await runtime.start({
    executionId: "exec-reconcile-recorded",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const stored = await store.findByExecutionId("exec-reconcile-recorded");
  assert.equal(stored?.report.calls.length, 1);
  assert.equal(stored?.report.calls[0]?.summary, "already recorded");
  await runtime.shutdown();
});

test("a rejected reconciliation releases reserved effects without settlement", async () => {
  const { store, runtime } = fixture();
  const settlements: string[] = [];
  const adapter = createFakeAdapter({
    getOperationStatus: async (operationId) => ({
      status: "known",
      result: {
        ...completedResult(operationId),
        status: "rejected",
        summary: "the target rejected the operation",
        consumedEffects: [],
        effectsKnown: true,
        error: { code: "rejected", message: "the target rejected it" },
      },
    }),
    settleEffect: async (request) => {
      settlements.push(request.operationId);
    },
  });
  const material = makeMaterial({
    executionId: "exec-reconcile-rejected",
    pendingOperation: true,
    reservedEffects: { "item.wood": { reserved: 2, consumed: 0 } },
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-reconcile-rejected",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "failed");
  }
  assert.deepEqual(settlements, []);
  const stored = await store.findByExecutionId("exec-reconcile-rejected");
  assert.equal(stored?.program.pendingOperation, undefined);
  assert.equal(stored?.report.calls[0]?.status, "rejected");
  assert.equal(stored?.budget.effects["item.wood"]?.reserved, 0);
  assert.equal(stored?.budget.effects["item.wood"]?.consumed, 0);
  await runtime.shutdown();
});

test("base evidence is not duplicated when the report already recorded the call", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const material = makeMaterial({
    executionId: "exec-recorded-call",
    existingCallReport: true,
  });
  await store.create(material);
  await runtime.start({
    executionId: "exec-recorded-call",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-recorded-call", "completed");
  assert.equal(adapter.invocations.length, 1);
  const stored = await store.findByExecutionId("exec-recorded-call");
  assert.equal(stored?.report.calls.length, 1);
  assert.equal(stored?.report.calls[0]?.summary, "already recorded");
  assert.equal(stored?.report.observedEffects.length, 0);
  await runtime.shutdown();
});

test("a resumed running material keeps its original startedAt", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const base = makeMaterial({ executionId: "exec-started-at" });
  const resumed: ExecutionMaterial = {
    ...base,
    program: { ...base.program, phase: "running" },
    report: { ...base.report, status: "running", startedAt: 500 },
  };
  await store.create(resumed);
  await runtime.start({
    executionId: "exec-started-at",
    materialRef: resumed.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-started-at", "completed");
  const stored = await store.findByExecutionId("exec-started-at");
  assert.equal(stored?.report.startedAt, 500);
  await runtime.shutdown();
});

test("the runtime uses its default clock when none is injected", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store });
  const adapter = createFakeAdapter();
  const material = makeMaterial();
  await store.create(material);
  const startedBefore = Date.now();
  await runtime.start({
    executionId: "exec-default-clock",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(runtime, "exec-default-clock", "completed");
  const finishedAfter = Date.now();
  assert.equal(status?.status, "completed");
  assert.ok((status?.updatedAt ?? 0) >= startedBefore);
  assert.ok((status?.updatedAt ?? 0) <= finishedAfter);
  await runtime.shutdown();
});

test("cancellation after reservation releases effects before dispatch", async () => {
  const { store, runtime } = fixture();
  const controller = new AbortController();
  const settlements: string[] = [];
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 1 }],
    reserveEffect: async () => {
      controller.abort();
      return { kind: "reserved" };
    },
    settleEffect: async (request) => {
      settlements.push(request.operationId);
    },
  });
  const material = makeMaterial();
  await store.create(material);
  await runtime.start(
    {
      executionId: "exec-cancel-reserve",
      materialRef: material.materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    },
    controller.signal,
  );
  const status = await waitForStatus(
    runtime,
    "exec-cancel-reserve",
    "cancelled",
  );
  assert.equal(status?.status, "cancelled");
  assert.equal(adapter.invocations.length, 0);
  const stored = await store.findByExecutionId("exec-cancel-reserve");
  assert.equal(stored?.budget.calls, 0);
  assert.deepEqual(stored?.budget.effects["item.wood"], {
    reserved: 0,
    consumed: 0,
  });
  assert.equal(settlements.length, 1);
  await runtime.shutdown();
});

test("a settlement failure after a completed operation keeps the confirmed call", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 1 }],
    reserveEffect: async () => ({ kind: "reserved" }),
    settleEffect: async () => {
      throw new Error("settle down");
    },
  });
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-settle-completed",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(
    runtime,
    "exec-settle-completed",
    "completed",
  );
  assert.equal(status?.error, undefined);
  const stored = await store.findByExecutionId("exec-settle-completed");
  assert.equal(stored?.report.calls.length, 1);
  assert.equal(stored?.report.calls[0]?.status, "completed");
  assert.deepEqual(stored?.budget.effects["item.wood"], {
    reserved: 0,
    consumed: 0,
  });
  await runtime.shutdown();
});

test("a settlement failure after a rejected operation keeps the rejection evidence", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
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
    settleEffect: async () => {
      throw new Error("settle down");
    },
  });
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-settle-rejected",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(
    runtime,
    "exec-settle-rejected",
    "failed",
  );
  assert.equal(status?.error?.code, "refused");
  const stored = await store.findByExecutionId("exec-settle-rejected");
  assert.equal(stored?.report.calls.length, 1);
  assert.equal(stored?.report.calls[0]?.status, "rejected");
  await runtime.shutdown();
});

test("the report carries budget request/grant and validator identity", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const material = makeMaterial();
  await store.create(material);
  await runtime.start({
    executionId: "exec-report",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-report", "completed");
  const stored = await store.findByExecutionId("exec-report");
  assert.deepEqual(
    stored?.report.budgetRequested,
    material.description.budget.request,
  );
  assert.deepEqual(
    stored?.report.budgetGranted,
    material.description.budget.granted,
  );
  assert.deepEqual(stored?.report.validator, material.description.validator);
  const page = await runtime.readResult({
    executionId: "exec-report",
    sessionId: SESSION,
  });
  assert.ok(page.content.includes("\"budgetRequested\""));
  assert.ok(page.content.includes("\"validator\""));
  await runtime.shutdown();
});

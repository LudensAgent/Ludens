import assert from "node:assert/strict";
import test from "node:test";

import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type {
  ExecutionMaterialStore,
  SkillAdapterPort,
  SkillExecutionLifecycleEvent,
  SkillGrantAuthority,
} from "@ludensagent/execution";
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

async function storeMaterial(
  store: ExecutionMaterialStore,
  options: {
    readonly executionId?: string;
    readonly adapter?: SkillAdapterPort;
    readonly description?: ReturnType<typeof fixedDescription>;
  } = {},
): Promise<{ executionId: string; materialRef: string }> {
  const executionId = options.executionId ?? "exec-1";
  const adapter = options.adapter ?? createFakeAdapter().port;
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: `origin:${executionId}`,
  });
  await store.create(
    createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: ORIGIN,
      description: options.description ?? fixedDescription(),
      binding: adapter.binding,
      environment: environment(),
      clock: () => 1_000,
    }),
  );
  return { executionId, materialRef };
}

function fixture() {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  return { store, runtime };
}

test("start fails closed for missing material and reports terminal replays idempotently", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const missing = await runtime.start({
    executionId: "absent",
    materialRef: "mat_absent",
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(missing.kind, "rejected");
  if (missing.kind === "rejected") {
    assert.equal(missing.code, "material_missing");
  }

  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, executionId, "completed");
  const replay = await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(replay.kind, "accepted");
  if (replay.kind === "accepted") {
    assert.equal(replay.status, "completed");
  }
  assert.equal(adapter.invocations.length, 1);
  await runtime.shutdown();
});

test("material linked to another execution is rejected before dispatch", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:linked",
  });
  await store.create({
    ...createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: ORIGIN,
      description: fixedDescription(),
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    }),
    executionId: "exec-other",
  });
  const outcome = await runtime.start({
    executionId: "exec-1",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind === "rejected") {
    assert.equal(outcome.code, "material_conflict");
  }
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("start rejects a foreign binding before reconciling persisted material", async () => {
  const { store, runtime } = fixture();
  const owner = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:foreign-binding",
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: owner.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  await store.create(base);
  await store.update(
    {
      ...base,
      executionId: "exec-foreign-binding",
      version: 1,
      updatedAt: 1_000,
      program: {
        ...base.program,
        phase: "dispatching",
        pendingOperation: {
          path: "root",
          operationId: "op-existing",
          implementation: IMPLEMENTATION,
          status: "dispatching",
          preparedAt: 1_000,
        },
      },
      report: {
        ...base.report,
        executionId: "exec-foreign-binding",
        status: "running",
      },
    },
    0,
  );
  let lookups = 0;
  const foreign = createFakeAdapter({
    binding: { portId: "port.other", scopeId: "s9" },
    getOperationStatus: async () => {
      lookups += 1;
      return { status: "known", result: completedResult("op-existing") };
    },
  });

  const outcome = await runtime.start({
    executionId: "exec-foreign-binding",
    materialRef,
    adapter: foreign.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind === "rejected") {
    assert.equal(outcome.code, "binding_mismatch");
  }
  assert.equal(lookups, 0);
  const stored = await store.findByExecutionId("exec-foreign-binding");
  assert.equal(stored?.report.status, "running");
  assert.equal(stored?.program.pendingOperation?.operationId, "op-existing");
  await runtime.shutdown();
});

test("start refuses to reconcile a dispatched operation in a changed environment", async () => {
  const { store, runtime } = fixture();
  const owner = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:changed-environment",
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: owner.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  await store.create(base);
  await store.update(
    {
      ...base,
      executionId: "exec-changed-environment",
      version: 1,
      updatedAt: 1_000,
      program: {
        ...base.program,
        phase: "dispatching",
        pendingOperation: {
          path: "root",
          operationId: "op-existing",
          implementation: IMPLEMENTATION,
          status: "dispatching",
          preparedAt: 1_000,
        },
      },
      report: {
        ...base.report,
        executionId: "exec-changed-environment",
        status: "running",
      },
    },
    0,
  );
  let lookups = 0;
  const changed = createFakeAdapter({
    environment: environment({ environmentRevision: "env-r2" }),
    getOperationStatus: async () => {
      lookups += 1;
      return { status: "known", result: completedResult("op-existing") };
    },
  });

  const outcome = await runtime.start({
    executionId: "exec-changed-environment",
    materialRef,
    adapter: changed.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind === "rejected") {
    assert.equal(outcome.code, "stale_environment");
  }
  assert.equal(lookups, 0, "a changed environment must not query the old operation");
  const stored = await store.findByExecutionId("exec-changed-environment");
  assert.equal(stored?.report.status, "running");
  assert.equal(stored?.program.pendingOperation?.operationId, "op-existing");
  assert.equal(stored?.binding.portId, owner.port.binding.portId);
  await runtime.shutdown();
});

test("start keeps a dispatched operation unknown when the Adapter is unavailable", async () => {
  const { store, runtime } = fixture();
  const owner = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: "origin:adapter-offline",
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: owner.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  await store.create(base);
  await store.update(
    {
      ...base,
      executionId: "exec-adapter-offline",
      version: 1,
      updatedAt: 1_000,
      program: {
        ...base.program,
        phase: "dispatching",
        pendingOperation: {
          path: "root",
          operationId: "op-existing",
          implementation: IMPLEMENTATION,
          status: "dispatching",
          preparedAt: 1_000,
        },
      },
      report: {
        ...base.report,
        executionId: "exec-adapter-offline",
        status: "running",
      },
    },
    0,
  );
  const offline = createFakeAdapter({
    environmentError: new Error("the adapter is offline"),
  });
  const outcome = await runtime.start({
    executionId: "exec-adapter-offline",
    materialRef,
    adapter: offline.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind === "rejected") {
    assert.equal(outcome.code, "adapter_unavailable");
  }
  assert.equal(offline.invocations.length, 0);
  const stored = await store.findByExecutionId("exec-adapter-offline");
  assert.equal(stored?.report.status, "running");
  assert.equal(stored?.program.pendingOperation?.operationId, "op-existing");
  await runtime.shutdown();
});

test("start reports a malformed adapter binding as invalid input", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly binding: unknown;
  }> = [
    {
      label: "empty port id",
      binding: { portId: "", scopeId: "s1" },
    },
    {
      label: "empty scope id",
      binding: { portId: "port.test", scopeId: "" },
    },
    {
      label: "non-string port id",
      binding: { portId: 1, scopeId: "s1" },
    },
    { label: "missing binding", binding: null },
  ];
  for (const entry of cases) {
    const malformed = {
      ...adapter.port,
      binding: entry.binding,
    } as unknown as SkillAdapterPort;
    const outcome = await runtime.start({
      executionId,
      materialRef,
      adapter: malformed,
      grantAuthority: allowAllGrants,
    });
    assert.equal(outcome.kind, "rejected", entry.label);
    if (outcome.kind === "rejected") {
      assert.equal(outcome.code, "invalid_input", entry.label);
    }
  }
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("cancellation is requested, idempotent, and only terminal when confirmed", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    invoke: async (request) =>
      new Promise((resolve) => {
        const finish = (): void =>
          resolve({
            ...completedResult(request.operationId),
            status: "cancelled",
            summary: "cancelled by adapter",
            consumedEffects: [],
            effectsKnown: true,
          });
        if (request.signal?.aborted === true) {
          finish();
          return;
        }
        request.signal?.addEventListener("abort", finish, { once: true });
      }),
  });
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const deadline = Date.now() + 1_000;
  while (adapter.invocations.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(adapter.invocations.length, 1);

  const first = await runtime.cancel(executionId, {
    requestId: "r1",
    reason: "agent requested",
  });
  assert.equal(first.kind, "requested");
  const second = await runtime.cancel(executionId, {
    requestId: "r2",
    reason: "retry",
  });
  assert.equal(second.kind === "requested" || second.kind === "terminal", true);

  const status = await waitForStatus(runtime, executionId, "cancelled");
  assert.equal(status?.status, "cancelled");
  const after = await runtime.cancel(executionId, {
    requestId: "r3",
    reason: "after terminal",
  });
  assert.equal(after.kind, "terminal");
  const unknown = await runtime.cancel("absent", {
    requestId: "r4",
    reason: "unknown",
  });
  assert.equal(unknown.kind, "not_found");
  await runtime.shutdown();
});

test("shutdown during the start handoff does not wait for an unassigned task", async () => {
  const base = createInMemoryExecutionMaterialStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const enteredUpdate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gated: ExecutionMaterialStore = {
    ...base,
    async update(material, expectedVersion) {
      entered();
      await gate;
      return base.update(material, expectedVersion);
    },
  };
  const runtime = createSkillExecutionRuntime({
    store: gated,
    clock: () => 2_000,
  });
  const adapter = createFakeAdapter();
  const { executionId, materialRef } = await storeMaterial(base, {
    executionId: "exec-shutdown-handoff",
    adapter: adapter.port,
  });
  const starting = runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await enteredUpdate;
  const shutdown = runtime.shutdown();
  release();
  await shutdown;
  const outcome = await starting;
  assert.equal(outcome.kind, "accepted");
  const status = await waitForStatus(runtime, executionId, "cancelled");
  assert.equal(status?.status, "cancelled");
  await runtime.shutdown();
});

test("cancelling from a terminal lifecycle observer reports the terminal status", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const { executionId, materialRef } = await storeMaterial(store, {
    executionId: "exec-terminal-observer",
    adapter: adapter.port,
  });
  const outcomes: Array<Awaited<ReturnType<typeof runtime.cancel>>> = [];
  runtime.subscribe((event) => {
    if (event.status !== "completed") {
      return;
    }
    void runtime
      .cancel(executionId, { requestId: "observer", reason: "observer" })
      .then((outcome) => outcomes.push(outcome));
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, executionId, "completed");
  const deadline = Date.now() + 1_000;
  while (outcomes.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]?.kind, "terminal");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.program.cancellationRequested, false);
  await runtime.shutdown();
});

test("lifecycle subscribers see running and terminal facts and cannot break execution", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const events: SkillExecutionLifecycleEvent[] = [];
  runtime.subscribe(() => {
    throw new Error("observer failure");
  });
  runtime.subscribe((event) => events.push(event));
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, executionId, "completed");
  assert.ok(events.some((event) => event.status === "running"));
  assert.ok(events.some((event) => event.status === "completed"));
  await runtime.shutdown();
});

test("an Adapter exception after dispatch yields unknown and retains the operation", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    invoke: async () => {
      throw new Error("transport closed");
    },
  });
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(runtime, executionId, "unknown");
  assert.equal(status?.error?.code, "operation_unknown");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.program.pendingOperation?.status, "dispatching");
  await runtime.shutdown();
});

test("a dispatched exception is reconciled by operation id without replay", async () => {
  const { store, runtime } = fixture();
  const lookups: string[] = [];
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 2 }],
    invoke: async () => {
      throw new Error("transport closed");
    },
    getOperationStatus: async (operationId) => {
      lookups.push(operationId);
      return {
        status: "known",
        result: {
          ...completedResult(operationId),
          consumedEffects: [{ effectKey: "item.wood", amount: 2 }],
          effectsKnown: true,
        },
      };
    },
    settleEffect: async () => undefined,
  });
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  assert.equal(adapter.invocations.length, 1);
  assert.deepEqual(lookups, adapter.invocations);
  assert.deepEqual(adapter.settlements, adapter.invocations);
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.program.pendingOperation, undefined);
  assert.equal(material?.report.calls.length, 1);
  assert.equal(material?.report.calls[0]?.status, "completed");
  assert.equal(material?.report.calls[0]?.evidence.length, 1);
  assert.deepEqual(material?.report.observedEffects, [
    { effectKey: "item.wood", amount: 2 },
  ]);
  assert.deepEqual(material?.budget.effects["item.wood"], {
    reserved: 0,
    consumed: 2,
  });
  await runtime.shutdown();
});

test("a lookup for a different operation keeps the dispatched call unknown", async () => {
  const { store, runtime } = fixture();
  const lookups: string[] = [];
  const adapter = createFakeAdapter({
    invoke: async () => {
      throw new Error("transport closed");
    },
    getOperationStatus: async (operationId) => {
      lookups.push(operationId);
      return {
        status: "known",
        result: completedResult("op-other"),
      };
    },
  });
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(runtime, executionId, "unknown");
  assert.equal(status?.error?.code, "operation_unknown");
  assert.equal(adapter.invocations.length, 1);
  assert.equal(lookups.length, 1);
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.program.pendingOperation?.status, "dispatching");
  assert.equal(material?.report.calls[0]?.status, "unknown");
  await runtime.shutdown();
});

test("effect reservation and settlement are delegated to the Adapter Port", async () => {
  const reserved = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 2 }],
    reserveEffect: async () => ({ kind: "rejected", reason: "quota" }),
  });
  const reservedFixture = fixture();
  const reservedStart = await storeMaterial(reservedFixture.store, {
    adapter: reserved.port,
  });
  await reservedFixture.runtime.start({
    executionId: reservedStart.executionId,
    materialRef: reservedStart.materialRef,
    adapter: reserved.port,
    grantAuthority: allowAllGrants,
  });
  const rejected = await waitForStatus(
    reservedFixture.runtime,
    reservedStart.executionId,
    "failed",
  );
  assert.equal(rejected?.error?.code, "effect_budget_exhausted");
  assert.equal(reserved.invocations.length, 0);
  assert.equal(reserved.reservations.length, 1);
  await reservedFixture.runtime.shutdown();

  const settledAdapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 2 }],
    result: {
      ...completedResult("op"),
      consumedEffects: [{ effectKey: "item.wood", amount: 1 }],
      effectsKnown: true,
    },
    reserveEffect: async () => ({ kind: "reserved" }),
    settleEffect: async () => undefined,
  });
  const settledFixture = fixture();
  const settledStart = await storeMaterial(settledFixture.store, {
    adapter: settledAdapter.port,
  });
  await settledFixture.runtime.start({
    executionId: settledStart.executionId,
    materialRef: settledStart.materialRef,
    adapter: settledAdapter.port,
    grantAuthority: allowAllGrants,
  });
  const completed = await waitForStatus(
    settledFixture.runtime,
    settledStart.executionId,
    "completed",
  );
  assert.equal(completed?.status, "completed");
  assert.deepEqual(settledAdapter.settlements.length, 1);
  const material = await settledFixture.store.findByExecutionId(
    settledStart.executionId,
  );
  assert.deepEqual(material?.budget.effects["item.wood"], {
    reserved: 0,
    consumed: 1,
  });
  await settledFixture.runtime.shutdown();
});

test("per-operation grant denial stops the call before dispatch", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 1 }],
  });
  const operationDenied: SkillGrantAuthority = {
    async check(request) {
      if (request.operation !== undefined) {
        return { allowed: false, code: "operation_denied", reason: "no effect grant" };
      }
      return {
        allowed: true,
        grantRef: request.grantRef,
        allowedNamespaces: [...request.requiredNamespaces],
      };
    },
  };
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: operationDenied,
  });
  const status = await waitForStatus(runtime, executionId, "failed");
  assert.equal(status?.error?.code, "permission_denied");
  assert.equal(adapter.invocations.length, 0);
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.budget.calls, 0);
  await runtime.shutdown();
});

test("an unconfirmed effect boundary keeps the reservation and completeness unknown", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 2 }],
    result: {
      ...completedResult("op"),
      consumedEffects: [{ effectKey: "item.wood", amount: 1 }],
      effectsKnown: false,
    },
  });
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "unknown");
  assert.equal(status?.error, undefined);
  const material = await store.findByExecutionId(executionId);
  assert.deepEqual(material?.budget.effects["item.wood"], {
    reserved: 2,
    consumed: 0,
  });
  await runtime.shutdown();
});

test("result reads reject bad cursors and foreign bindings", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter();
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, executionId, "completed");
  for (const cursor of [
    "not-a-number",
    "999999",
    "NDI",
    "eyJ2ZXJzaW9uIjoyfQ",
    "a".repeat(600),
  ]) {
    await assert.rejects(
      runtime.readResult({ executionId, sessionId: SESSION, cursor }),
      (error: unknown) =>
        (error as { code?: string }).code === "invalid_input",
      cursor,
    );
  }
  const page = await runtime.readResult({
    executionId,
    sessionId: SESSION,
    maxBytes: 60,
  });
  assert.ok(page.cursor !== undefined);
  const other = await storeMaterial(store, {
    executionId: "exec-other",
    adapter: adapter.port,
  });
  await runtime.start({
    executionId: other.executionId,
    materialRef: other.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, other.executionId, "completed");
  await assert.rejects(
    runtime.readResult({
      executionId: other.executionId,
      sessionId: SESSION,
      cursor: page.cursor,
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  const material = await store.findByExecutionId(executionId);
  assert.ok(material !== null);
  await store.update(
    {
      ...material,
      version: material.version + 1,
      updatedAt: material.updatedAt + 1,
      report: {
        ...material.report,
        evidenceRefs: [...material.report.evidenceRefs, "evidence:updated"],
      },
    },
    material.version,
  );
  await assert.rejects(
    runtime.readResult({
      executionId,
      sessionId: SESSION,
      cursor: page.cursor,
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "stale_cursor",
  );
  await assert.rejects(
    runtime.readResult({
      executionId,
      sessionId: SESSION,
      binding: { portId: "other", scopeId: "other" },
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "result_unavailable",
  );
  await runtime.shutdown();
});

test("shutdown aborts active work and rejects later starts", async () => {
  const { store, runtime } = fixture();
  const adapter = createFakeAdapter({ invokeDelayMs: 100 });
  const { executionId, materialRef } = await storeMaterial(store, {
    adapter: adapter.port,
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await runtime.shutdown();
  const after = await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(after.kind, "rejected");
  if (after.kind === "rejected") {
    assert.equal(after.code, "cancelled");
  }
});

test("settled unknown outcomes carry settled=true and error across lifecycle, status, replay start, and restart recovery", async () => {
  const { store, runtime } = fixture();
  const events: SkillExecutionLifecycleEvent[] = [];
  runtime.subscribe((event) => events.push(event));

  const adapter = createFakeAdapter({
    invoke: async (request) => ({
      operationId: request.operationId,
      status: "unknown",
      summary: "interaction effect could not be confirmed",
      observedAt: 2_100,
      evidence: [],
      consumedEffects: [],
      effectsKnown: true,
      error: {
        code: "effect_unconfirmed",
        message: "interaction effect could not be confirmed",
      },
    }),
  });
  const { executionId, materialRef } = await storeMaterial(store, {
    executionId: "exec-settled-unknown",
    adapter: adapter.port,
  });

  const started = await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(started.kind, "accepted");
  if (started.kind === "accepted") {
    assert.equal(started.status, "running");
    assert.equal(started.settled, undefined);
  }

  const finalStatus = await waitForStatus(runtime, executionId, "unknown");
  assert.ok(finalStatus !== null);
  assert.equal(finalStatus.status, "unknown");
  assert.equal(finalStatus.settled, true);
  assert.equal(finalStatus.error?.code, "operation_unknown");

  const unknownEvent = events.find((event) => event.status === "unknown");
  assert.ok(unknownEvent !== undefined, "unknown lifecycle event should be emitted");
  assert.equal(unknownEvent.type, "important_event");
  assert.equal(unknownEvent.settled, true);
  assert.equal(unknownEvent.error?.code, "operation_unknown");

  const runningEvent = events.find((event) => event.status === "running");
  assert.equal(runningEvent?.settled, undefined);

  // Replaying start on an already-parked unknown material must return settled=true
  // and must not re-invoke the adapter.
  const replay = await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(replay.kind, "accepted");
  if (replay.kind === "accepted") {
    assert.equal(replay.status, "unknown");
    assert.equal(replay.settled, true);
    assert.equal(replay.error?.code, "operation_unknown");
  }
  assert.equal(adapter.invocations.length, 1);

  // An orphaned running execution seen by a fresh runtime after restart reports
  // settled=true with runtime_interrupted.
  let releaseHanging!: () => void;
  const hanging = new Promise<void>((resolve) => {
    releaseHanging = resolve;
  });
  const slowAdapter = createFakeAdapter({
    invoke: async (request) => {
      await hanging;
      return completedResult(request.operationId);
    },
  });
  const orphan = await storeMaterial(store, {
    executionId: "exec-orphan",
    adapter: slowAdapter.port,
  });
  await runtime.start({
    executionId: orphan.executionId,
    materialRef: orphan.materialRef,
    adapter: slowAdapter.port,
    grantAuthority: allowAllGrants,
  });
  const liveStatus = await runtime.getStatus(orphan.executionId);
  assert.equal(liveStatus?.status, "running");
  assert.equal(liveStatus?.settled, undefined);

  const restarted = createSkillExecutionRuntime({ store, clock: () => 3_000 });
  const orphanedStatus = await restarted.getStatus(orphan.executionId);
  assert.equal(orphanedStatus?.status, "unknown");
  assert.equal(orphanedStatus?.settled, true);
  assert.equal(orphanedStatus?.error?.code, "runtime_interrupted");

  releaseHanging();
  await restarted.shutdown();
  await runtime.shutdown();
});

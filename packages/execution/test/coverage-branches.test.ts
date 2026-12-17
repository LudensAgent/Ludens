import assert from "node:assert/strict";
import test from "node:test";

import type { FixedExecutionDescription } from "@ludensagent/capabilities/resolution/fixed-description";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
  serializeReport,
} from "@ludensagent/execution";
import type {
  ExecutionMaterial,
  ExecutionMaterialStore,
} from "@ludensagent/execution";
import {
  sameSkillRef,
} from "@ludensagent/execution/description";
import {
  createBudgetState,
  reserveEffects,
  totalConsumed,
} from "@ludensagent/execution/budget";
import {
  BASE_REF,
  allowAllGrants,
  createFakeAdapter,
  derivedFixedDescription,
  environment,
  fixedDescription,
  sealDescription,
  waitForStatus,
} from "./helpers.ts";

const SESSION = "session-1";
const ORIGIN = {
  sessionId: SESSION,
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
} as const;

function draft(description: FixedExecutionDescription) {
  const adapter = createFakeAdapter();
  return {
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: "origin:branches",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  };
}

function expectInvalid(
  label: string,
  description: FixedExecutionDescription,
  code = "invalid_description",
  seal = true,
): void {
  const candidate =
    seal && typeof description === "object" && description !== null
      ? (() => {
          const { fingerprint: _fingerprint, ...body } = description;
          return sealDescription(body);
        })()
      : description;
  assert.throws(
    () => createExecutionMaterial(draft(candidate)),
    (error: unknown) =>
      (error as { code?: string }).code === code,
    label,
  );
}

test("description verification covers malformed refs, nodes, and IR envelopes", () => {
  const base = fixedDescription();
  const baseNode = base.nodes[0]! as Extract<
    FixedExecutionDescription["nodes"][number],
    { kind: "base" }
  >;
  const derived = derivedFixedDescription();
  const derivedNode = derived.nodes[1]! as Extract<
    FixedExecutionDescription["nodes"][number],
    { kind: "derived" }
  >;
  if (derivedNode.derived.kind === "js") throw Error("Expected IR fixture");

  expectInvalid("root ref null", {
    ...base,
    root: null,
  } as unknown as FixedExecutionDescription);
  expectInvalid("empty ref field", {
    ...base,
    nodes: [{ ...baseNode, ref: { ...BASE_REF, namespace: "" } }],
  } as unknown as FixedExecutionDescription);
  expectInvalid("node null", {
    ...base,
    nodes: [null],
  } as unknown as FixedExecutionDescription);
  expectInvalid(
    "missing version match",
    {
      ...base,
      nodes: [{ ...baseNode, versionMatch: undefined }],
    } as unknown as FixedExecutionDescription,
    "invalid_description",
    false,
  );
  expectInvalid(
    "missing base payload",
    {
      ...base,
      nodes: [{ ...baseNode, base: undefined }],
    } as unknown as FixedExecutionDescription,
    "invalid_description",
    false,
  );
  expectInvalid("empty base registration id", {
    ...base,
    nodes: [
      {
        ...baseNode,
        base: { ...baseNode.base, registrationId: "" },
      },
    ],
  } as unknown as FixedExecutionDescription);
  expectInvalid(
    "missing derived payload",
    {
      ...derived,
      nodes: [derived.nodes[0]!, { ...derivedNode, derived: undefined }],
    } as unknown as FixedExecutionDescription,
    "invalid_description",
    false,
  );
  expectInvalid("empty derived artifact id", {
    ...derived,
    nodes: [
      derived.nodes[0]!,
      {
        ...derivedNode,
        derived: { ...derivedNode.derived, artifactId: "" },
      },
    ],
  } as unknown as FixedExecutionDescription);
  expectInvalid(
    "description not an object",
    null as unknown as FixedExecutionDescription,
    "invalid_description",
    false,
  );
  expectInvalid("nodes not an array", {
    ...base,
    nodes: "missing",
  } as unknown as FixedExecutionDescription);
  expectInvalid("order ref outside closure", {
    ...base,
    order: [{ ...BASE_REF, skillId: "absent" }],
  });
  expectInvalid(
    "missing budget",
    {
      ...base,
      budget: undefined,
    } as unknown as FixedExecutionDescription,
    "invalid_description",
    false,
  );
  expectInvalid("empty implementation field", {
    ...base,
    nodes: [
      {
        ...baseNode,
        base: {
          ...baseNode.base,
          implementation: {
            ...baseNode.base.implementation,
            implementationId: "",
          },
        },
      },
    ],
  } as unknown as FixedExecutionDescription);
  expectInvalid("IR not an object", {
    ...derived,
    nodes: [
      derived.nodes[0]!,
      {
        ...derivedNode,
        derived: { ...derivedNode.derived, ir: null },
      },
    ],
  } as unknown as FixedExecutionDescription);
  expectInvalid("IR root null", {
    ...derived,
    nodes: [
      derived.nodes[0]!,
      {
        ...derivedNode,
        derived: {
          ...derivedNode.derived,
          ir: { ...derivedNode.derived.ir, root: null },
        },
      },
    ],
  } as unknown as FixedExecutionDescription);

  assert.equal(sameSkillRef(BASE_REF, { ...BASE_REF }), true);
  assert.equal(
    sameSkillRef(BASE_REF, { ...BASE_REF, version: "2" }),
    false,
  );
});

test("derived IR target collection accepts sequence/if/foreach/repeat nodes", () => {
  const derived = derivedFixedDescription();
  const node = derived.nodes[1]! as Extract<
    FixedExecutionDescription["nodes"][number],
    { kind: "derived" }
  >;
  if (node.derived.kind === "js") throw Error("Expected IR fixture");
  const condition = {
    op: "compare",
    cmp: "eq",
    left: { type: "literal", value: 1 },
    right: { type: "literal", value: 1 },
  } as const;
  const call = {
    type: "call",
    callId: "call-nested",
    target: BASE_REF,
    inputs: {},
  } as const;
  const { fingerprint: _fingerprint, ...derivedBody } = derived;
  const description = sealDescription({
    ...derivedBody,
    nodes: [
      derived.nodes[0]!,
      {
        ...node,
        derived: {
          ...node.derived,
          ir: {
            ...node.derived.ir,
            root: {
              type: "sequence",
              steps: [
                call,
                {
                  type: "if",
                  condition,
                  then: call,
                  else: call,
                  unknown: call,
                },
                {
                  type: "foreach",
                  over: { type: "ref", source: "input", path: ["items"] },
                  itemAs: "item",
                  maxItems: 2,
                  body: call,
                },
                {
                  type: "repeat",
                  maxIterations: 2,
                  body: call,
                  until: condition,
                },
              ],
            },
          },
        },
      },
    ],
  } as unknown as Omit<FixedExecutionDescription, "fingerprint">);
  assert.doesNotThrow(() => createExecutionMaterial(draft(description)));
});

async function materialFor(
  idempotencyKey: string,
  clock = 1_000,
): Promise<ExecutionMaterial> {
  const adapter = createFakeAdapter();
  return createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey,
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => clock,
  });
}

test("effect totals aggregate declarations and include unreserved keys", () => {
  const empty = createBudgetState();
  assert.deepEqual(
    totalConsumed(empty, [
      { effectKey: "item.wood", amount: 1 },
      { effectKey: "item.stone", amount: 2 },
      { effectKey: "item.wood", amount: 2 },
    ]),
    [
      { effectKey: "item.wood", amount: 3 },
      { effectKey: "item.stone", amount: 2 },
    ],
  );
  const reserved = reserveEffects(
    empty,
    [{ effectKey: "item.wood", amount: 2 }],
    [],
  );
  assert.deepEqual(
    totalConsumed(reserved, [{ effectKey: "item.wood", amount: 1 }]),
    [{ effectKey: "item.wood", amount: 1 }],
  );
});

test("material references stay compatible with the canonical-JSON encoding", () => {
  const cases = [
    {
      sessionId: "session-1",
      idempotencyKey: "origin:exec-1",
      expected:
        "mat_faec4aea77602ce20dd8846abb290bd5eb82d622270563d0c5c2ec794e3c85fc",
    },
    {
      sessionId: 's"1',
      idempotencyKey: "key:with\\slash",
      expected:
        "mat_897af9351521d8af355b834641ec7a83e69a8ad8d09966b37e1bfd4f0e971e7c",
    },
  ];
  for (const entry of cases) {
    assert.equal(
      deriveMaterialRef({
        sessionId: entry.sessionId,
        idempotencyKey: entry.idempotencyKey,
      }),
      entry.expected,
      entry.idempotencyKey,
    );
  }
});

test("material store validation rejects malformed create and update inputs", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const material = await materialFor("origin:validation");
  await assert.rejects(
    store.create(null as unknown as ExecutionMaterial),
    (error: unknown) =>
      (error as { code?: string }).code === "persistence_failure",
  );
  await assert.rejects(
    store.create({ ...material, format: "other" } as unknown as ExecutionMaterial),
    (error: unknown) =>
      (error as { code?: string }).code === "persistence_failure",
  );
  await assert.rejects(
    store.create({ ...material, schemaVersion: 2 } as unknown as ExecutionMaterial),
    (error: unknown) =>
      (error as { code?: string }).code === "unsupported_schema",
  );
  await assert.rejects(
    store.create({ ...material, materialRef: undefined } as unknown as ExecutionMaterial),
    (error: unknown) =>
      (error as { code?: string }).code === "persistence_failure",
  );
  await assert.rejects(
    store.create({ ...material, version: 1 }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );

  await store.create(material);
  const fresh = async (key: string) => {
    const freshStore = createInMemoryExecutionMaterialStore();
    const value = await materialFor(key);
    await freshStore.create(value);
    return { freshStore, value };
  };

  const invalidVersion = await fresh("origin:invalid-version");
  await assert.rejects(
    invalidVersion.freshStore.update(
      { ...invalidVersion.value, version: 2, updatedAt: 1_100 },
      0,
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  const expectedVersion = await fresh("origin:expected-version");
  await assert.rejects(
    expectedVersion.freshStore.update(
      { ...expectedVersion.value, version: 1, updatedAt: 1_100 },
      1,
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  const identity = await fresh("origin:identity");
  await assert.rejects(
    identity.freshStore.update(
      {
        ...identity.value,
        version: 1,
        updatedAt: 1_100,
        sessionId: "other-session",
      },
      0,
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "material_conflict",
  );
  const backwards = await fresh("origin:backwards");
  await assert.rejects(
    backwards.freshStore.update(
      { ...backwards.value, version: 1, updatedAt: 900 },
      0,
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  const linked = await fresh("origin:linked");
  await linked.freshStore.update(
    { ...linked.value, version: 1, updatedAt: 1_100, executionId: "exec-1" },
    0,
  );
  await assert.rejects(
    linked.freshStore.update(
      { ...linked.value, version: 2, updatedAt: 1_200, executionId: "exec-2" },
      1,
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "material_conflict",
  );
  await assert.rejects(
    store.listPending(0),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  await assert.rejects(
    store.listPending(101),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
});

test("material store lists non-terminal material in stable order", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const first = await materialFor("origin:a", 5_000);
  const second = await materialFor("origin:b", 5_000);
  await store.create(first);
  await store.create(second);
  const pending = await store.listPending(10);
  assert.deepEqual(
    pending.map((material) => material.materialRef),
    [first.materialRef, second.materialRef].sort(),
  );
  assert.ok(serializeReport(first).includes("\"status\":\"queued\""));
  assert.ok(!serializeReport(first).includes("\n  "));

  const terminal = {
    ...first,
    version: 1,
    updatedAt: 5_100,
    program: { ...first.program, phase: "completed" as const },
    report: { ...first.report, status: "completed" as const },
  };
  await store.update(terminal, 0);
  const remaining = await store.listPending(10);
  assert.deepEqual(
    remaining.map((material) => material.materialRef),
    [second.materialRef],
  );

  const later = await materialFor("origin:c", 6_000);
  await store.create(later);
  const ordered = await store.listPending(10);
  assert.deepEqual(
    ordered.map((material) => material.materialRef),
    [second.materialRef, later.materialRef],
  );
});

test("pending ordering breaks creation-time ties by material reference", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const first = await materialFor("origin:tie-a", 7_000);
  const second = await materialFor("origin:tie-b", 7_000);
  const [larger, smaller] =
    first.materialRef > second.materialRef
      ? [first, second]
      : [second, first];
  await store.create(larger);
  await store.create(smaller);
  const pending = await store.listPending(10);
  assert.deepEqual(
    pending.map((material) => material.materialRef),
    [smaller.materialRef, larger.materialRef],
  );
});

test("material updates with a stale expected version are rejected", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const material = await materialFor("origin:stale");
  await store.create(material);
  await assert.rejects(
    store.update({ ...material, version: 2, updatedAt: 1_100 }, 1),
    (error: unknown) =>
      (error as { code?: string }).code === "material_conflict",
  );
});

test("runtime start honors an already-aborted caller signal", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const material = await materialFor("origin:aborted");
  await store.create(material);
  const outcome = await runtime.start(
    {
      executionId: "exec-aborted",
      materialRef: material.materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    },
    AbortSignal.abort(),
  );
  assert.equal(outcome.kind, "accepted");
  const status = await waitForStatus(runtime, "exec-aborted", "cancelled");
  assert.equal(status?.status, "cancelled");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
  await runtime.shutdown();
});

test("a caller abort signal is forwarded to the in-flight execution", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter({ invokeDelayMs: 20 });
  const material = await materialFor("origin:forward-abort");
  await store.create(material);
  const controller = new AbortController();
  await runtime.start(
    {
      executionId: "exec-forward-abort",
      materialRef: material.materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    },
    controller.signal,
  );
  controller.abort("caller cancelled");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await runtime.shutdown();
});

test("duplicate starts while active do not dispatch twice", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter({ invokeDelayMs: 30 });
  const material = await materialFor("origin:duplicate");
  await store.create(material);
  const input = {
    executionId: "exec-duplicate",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  };
  const [first, second] = await Promise.all([
    runtime.start(input),
    runtime.start(input),
  ]);
  assert.equal(first.kind, "accepted");
  assert.equal(second.kind, "accepted");
  const third = await runtime.start(input);
  assert.equal(third.kind, "accepted");
  await waitForStatus(runtime, "exec-duplicate", "completed");
  assert.equal(adapter.invocations.length, 1);
  await runtime.shutdown();
});

test("cancel reports unconfirmed for material not active in this runtime", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const material = await materialFor("origin:idle");
  await store.create({ ...material, executionId: "exec-idle" });
  const result = await runtime.cancel("exec-idle", {
    requestId: "r1",
    reason: "none",
  });
  assert.equal(result.kind, "unconfirmed");
  assert.equal(await runtime.getStatus("absent"), null);
  assert.equal((await runtime.getStatus("exec-idle"))?.status, "queued");
  await runtime.shutdown();
});

test("getStatus reports unknown for orphaned running material not active in this runtime instance", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 5_000 });
  const material = await materialFor("origin:orphaned-running");
  await store.create({
    ...material,
    executionId: "exec-orphaned",
    updatedAt: 1_000,
    report: {
      ...material.report,
      executionId: "exec-orphaned",
      status: "running",
    },
  });
  const status = await runtime.getStatus("exec-orphaned");
  assert.ok(status !== null);
  assert.equal(status.status, "unknown");
  assert.equal(status.completeness, "unknown");
  assert.equal(status.updatedAt, 5_000);
  assert.equal(status.error?.code, "runtime_interrupted");
  assert.match(status.summary, /interrupted by runtime restart/);
  await runtime.shutdown();
});

test("subscription removal stops delivery", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const material = await materialFor("origin:unsubscribe");
  await store.create(material);
  const seen: string[] = [];
  const unsubscribe = runtime.subscribe((event) => seen.push(event.status));
  unsubscribe();
  await runtime.start({
    executionId: "exec-unsub",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, "exec-unsub", "completed");
  assert.deepEqual(seen, []);
  await runtime.shutdown();
});

test("a store failure during execution is contained and leaves the last confirmed state", async () => {
  const base = createInMemoryExecutionMaterialStore();
  let updates = 0;
  const flaky: ExecutionMaterialStore = {
    ...base,
    async update(material, expectedVersion) {
      updates += 1;
      if (updates > 1) {
        throw new Error("store down");
      }
      return base.update(material, expectedVersion);
    },
  };
  const runtime = createSkillExecutionRuntime({ store: flaky, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const material = await materialFor("origin:runtime-store-failure");
  await base.create(material);
  const outcome = await runtime.start({
    executionId: "exec-flaky",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const status = await runtime.getStatus("exec-flaky");
  assert.equal(status?.status, "running");
  await runtime.shutdown();
});

test("a cancellation request survives a store failure while marking the intent", async () => {
  const base = createInMemoryExecutionMaterialStore();
  let updates = 0;
  const flaky: ExecutionMaterialStore = {
    ...base,
    async update(material, expectedVersion) {
      updates += 1;
      if (updates > 1) {
        throw new Error("store down");
      }
      return base.update(material, expectedVersion);
    },
  };
  const runtime = createSkillExecutionRuntime({ store: flaky, clock: () => 2_000 });
  const adapter = createFakeAdapter({ invokeDelayMs: 50 });
  const material = await materialFor("origin:cancel-store-failure");
  await base.create(material);
  await runtime.start({
    executionId: "exec-cancel-flaky",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const result = await runtime.cancel("exec-cancel-flaky", {
    requestId: "r1",
    reason: "stop",
  });
  assert.equal(result.kind, "requested");
  await runtime.shutdown();
});

async function derivedMaterial(
  adapter: ReturnType<typeof createFakeAdapter>,
  idempotencyKey: string,
): Promise<ExecutionMaterial> {
  return createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey,
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description: derivedFixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
}

test("a derived root executes IR calls through the Adapter and reports output", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const material = await derivedMaterial(adapter, "origin:derived");
  await store.create(material);
  const outcome = await runtime.start({
    executionId: "exec-derived",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  const status = await waitForStatus(runtime, "exec-derived", "completed");
  assert.equal(status?.completeness, "complete");
  assert.equal(adapter.invocations.length, 1);
  const stored = await store.findByExecutionId("exec-derived");
  assert.equal(stored?.report.status, "completed");
  assert.equal(stored?.report.calls[0]?.path, "root");
  assert.equal(stored?.report.stopReason, undefined);

  const page = await runtime.readResult({
    executionId: "exec-derived",
    sessionId: SESSION,
    maxBytes: 120,
  });
  let assembled = page.content;
  let cursor = page.cursor;
  let last = page;
  while (cursor !== undefined) {
    const next = await runtime.readResult({
      executionId: "exec-derived",
      sessionId: SESSION,
      cursor,
      maxBytes: 120,
    });
    assembled += next.content;
    cursor = next.cursor;
    last = next;
  }
  assert.equal(last.complete, true);
  assert.equal(last.truncated, false);
  assert.equal(assembled, serializeReport(stored!));
  await runtime.shutdown();
});

test("cancelling a derived root between IR steps records partial evidence", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter({ invokeDelayMs: 20 });
  const description = derivedFixedDescription();
  const derivedNode = description.nodes[1]! as Extract<
    FixedExecutionDescription["nodes"][number],
    { kind: "derived" }
  >;
  if (derivedNode.derived.kind === "js") throw Error("Expected IR fixture");
  const { fingerprint: _fingerprint, ...body } = description;
  const sequenced = sealDescription({
    ...body,
    nodes: [
      description.nodes[0]!,
      {
        ...derivedNode,
        derived: {
          ...derivedNode.derived,
          ir: {
            ...derivedNode.derived.ir,
            root: {
              type: "sequence",
              steps: [
                {
                  type: "call" as const,
                  callId: "call-1",
                  target: BASE_REF,
                  inputs: {
                    target: { type: "literal" as const, value: "tree" },
                  },
                },
                {
                  type: "call" as const,
                  callId: "call-2",
                  target: BASE_REF,
                  inputs: {
                    target: { type: "literal" as const, value: "tree" },
                  },
                },
              ],
            },
          },
        },
      },
    ],
  });
  const material = createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: "origin:derived-cancel",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description: sequenced,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  await store.create(material);
  await runtime.start({
    executionId: "exec-derived-cancel",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const deadline = Date.now() + 1_000;
  while (adapter.invocations.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(adapter.invocations.length, 1);
  const requested = await runtime.cancel("exec-derived-cancel", {
    requestId: "r1",
    reason: "agent requested",
  });
  assert.equal(requested.kind, "requested");
  const status = await waitForStatus(runtime, "exec-derived-cancel", "cancelled");
  assert.equal(status?.completeness, "partial");
  const stored = await store.findByExecutionId("exec-derived-cancel");
  assert.equal(stored?.report.stopReason, "cancelled");
  assert.equal(stored?.report.calls.length, 1);
  await runtime.shutdown();
});

test("a store failure while a derived root runs finishes as a failed execution", async () => {
  const base = createInMemoryExecutionMaterialStore();
  let failed = false;
  const flaky: ExecutionMaterialStore = {
    ...base,
    async update(material, expectedVersion) {
      if (!failed && material.report.calls.length > 0) {
        failed = true;
        throw new Error("store down");
      }
      return base.update(material, expectedVersion);
    },
  };
  const runtime = createSkillExecutionRuntime({
    store: flaky,
    clock: () => 2_000,
  });
  const adapter = createFakeAdapter();
  const material = await derivedMaterial(adapter, "origin:derived-store");
  await base.create(material);
  const outcome = await runtime.start({
    executionId: "exec-derived-store",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  const status = await waitForStatus(runtime, "exec-derived-store", "failed");
  assert.equal(status?.error?.code, "interpreter_failure");
  assert.equal(adapter.invocations.length, 1);
  await runtime.shutdown();
});

test("a store failure during start rejects with an interpreter failure code", async () => {
  const base = createInMemoryExecutionMaterialStore();
  const failing: ExecutionMaterialStore = {
    ...base,
    async update() {
      throw new Error("store down");
    },
  };
  const runtime = createSkillExecutionRuntime({ store: failing, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const material = await materialFor("origin:store-failure");
  await base.create(material);
  const outcome = await runtime.start({
    executionId: "exec-store",
    materialRef: material.materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind === "rejected") {
    assert.equal(outcome.code, "interpreter_failure");
  }
  await runtime.shutdown();
});

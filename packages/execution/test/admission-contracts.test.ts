import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { FixedExecutionDescription } from "@ludensagent/capabilities/resolution/fixed-description";
import {
  createExecutionMaterial,
  createFileExecutionMaterialStore,
  createInMemoryExecutionMaterialStore,
  deriveMaterialRef,
  sameBinding,
  sameEnvironment,
  sameImplementationIdentity,
} from "@ludensagent/execution";
import {
  accountCall,
  accountLoopIteration,
  createBudgetState,
  observeDepth,
  releaseEffects,
  reservedDeclarations,
  reserveEffects,
  settleEffects,
  totalConsumed,
} from "@ludensagent/execution/budget";
import { verifyFixedDescription } from "@ludensagent/execution/description";
import {
  BASE_REF,
  IMPLEMENTATION,
  createFakeAdapter,
  derivedFixedDescription,
  environment,
  fixedDescription,
  sealDescription,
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
      idempotencyKey: "origin:invalid",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  };
}

function assertDescriptionRejected(
  description: FixedExecutionDescription,
  code: string,
  label: string,
  seal = true,
): void {
  const { fingerprint: _fingerprint, ...body } = description;
  const candidate = seal ? sealDescription(body) : description;
  assert.throws(
    () => createExecutionMaterial(draft(candidate)),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === code,
    label,
  );
}

test("fixed-description admission rejects unsupported or inconsistent input", () => {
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
  const unknownRef = {
    namespace: "example.game",
    skillId: "absent",
    version: "1.0.0",
    contentHash: "hash-absent",
  };
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly description: FixedExecutionDescription;
    readonly code: string;
    readonly seal?: boolean;
  }> = [
    {
      label: "unsupported format",
      description: { ...base, format: "other" } as unknown as FixedExecutionDescription,
      code: "unsupported_schema",
    },
    {
      label: "unsupported schema version",
      description: { ...base, schemaVersion: 2 } as unknown as FixedExecutionDescription,
      code: "unsupported_schema",
    },
    {
      label: "malformed description fingerprint",
      description: { ...base, fingerprint: "sha256:xyz" },
      code: "invalid_description",
      seal: false,
    },
    {
      label: "tampered dependency content hash",
      description: {
        ...base,
        nodes: [
          {
            ...baseNode,
            ref: { ...baseNode.ref, contentHash: "hash-tampered" },
          },
        ],
      },
      code: "invalid_description",
      seal: false,
    },
    {
      label: "tampered invocation inputs",
      description: { ...base, inputs: { target: "other" } },
      code: "invalid_description",
      seal: false,
    },
    {
      label: "malformed closure fingerprint",
      description: { ...base, closureFingerprint: "bad" },
      code: "invalid_description",
    },
    {
      label: "root missing from closure",
      description: { ...base, root: unknownRef },
      code: "invalid_description",
    },
    {
      label: "duplicate node",
      description: { ...base, nodes: [baseNode, baseNode] },
      code: "invalid_description",
    },
    {
      label: "order length mismatch",
      description: { ...base, order: [] },
      code: "invalid_description",
    },
    {
      label: "duplicate order entry",
      description: { ...base, order: [BASE_REF, BASE_REF] },
      code: "invalid_description",
    },
    {
      label: "edge outside closure",
      description: {
        ...base,
        edges: [{ from: BASE_REF, to: unknownRef }],
      },
      code: "invalid_description",
    },
    {
      label: "budget request above grant",
      description: {
        ...base,
        budget: {
          request: { ...base.budget.request, maxCalls: 99 },
          granted: base.budget.granted,
        },
      },
      code: "budget_exhausted",
    },
    {
      label: "non-integer requested call budget",
      description: {
        ...base,
        budget: {
          request: { ...base.budget.request, maxCalls: 1.5 },
          granted: base.budget.granted,
        },
      },
      code: "invalid_description",
    },
    {
      label: "negative granted depth budget",
      description: {
        ...base,
        budget: {
          request: { ...base.budget.request, maxDepth: 0 },
          granted: { ...base.budget.granted, maxDepth: -1 },
        },
      },
      code: "invalid_description",
    },
    {
      label: "requested closure size mismatch",
      description: {
        ...base,
        budget: {
          request: { ...base.budget.request, closureNodes: 2 },
          granted: base.budget.granted,
        },
      },
      code: "invalid_description",
    },
    {
      label: "empty environment revision",
      description: {
        ...base,
        environment: { ...base.environment, environmentRevision: "" },
      },
      code: "invalid_description",
    },
    {
      label: "empty grant reference",
      description: {
        ...base,
        authorization: { ...base.authorization, grantRef: "" },
      },
      code: "invalid_description",
    },
    {
      label: "malformed environment namespaces",
      description: {
        ...base,
        environment: {
          ...base.environment,
          allowedNamespaces: "bad",
        },
      } as unknown as FixedExecutionDescription,
      code: "invalid_description",
    },
    {
      label: "malformed required namespaces",
      description: {
        ...base,
        authorization: {
          ...base.authorization,
          requiredNamespaces: "bad",
        },
      } as unknown as FixedExecutionDescription,
      code: "invalid_description",
    },
    {
      label: "invalid node kind",
      description: {
        ...base,
        nodes: [{ ...baseNode, kind: "other" }],
      } as unknown as FixedExecutionDescription,
      code: "invalid_description",
    },
    {
      label: "incompatible version match",
      description: {
        ...base,
        nodes: [
          {
            ...baseNode,
            versionMatch: { status: "incompatible", reason: "version_mismatch" },
          },
        ],
      } as unknown as FixedExecutionDescription,
      code: "invalid_description",
    },
    {
      label: "missing implementation identity",
      description: {
        ...base,
        nodes: [
          {
            ...baseNode,
            base: { ...baseNode.base, implementation: undefined },
          },
        ],
      } as unknown as FixedExecutionDescription,
      code: "invalid_description",
      seal: false,
    },
    {
      label: "derived IR format unsupported",
      description: {
        ...derived,
        nodes: [
          derived.nodes[0]!,
          {
            ...derivedNode,
            derived: {
              ...derivedNode.derived,
              ir: { ...derivedNode.derived.ir, format: "other" },
            },
          },
        ],
      } as unknown as FixedExecutionDescription,
      code: "unsupported_schema",
    },
    {
      label: "derived IR schema unsupported",
      description: {
        ...derived,
        nodes: [
          derived.nodes[0]!,
          {
            ...derivedNode,
            derived: {
              ...derivedNode.derived,
              ir: { ...derivedNode.derived.ir, schemaVersion: 2 },
            },
          },
        ],
      } as unknown as FixedExecutionDescription,
      code: "unsupported_schema",
    },
    {
      label: "derived IR calls outside closure",
      description: {
        ...derived,
        nodes: [
          derived.nodes[0]!,
          {
            ...derivedNode,
            derived: {
              ...derivedNode.derived,
              ir: {
                ...derivedNode.derived.ir,
                root: {
                  type: "call",
                  callId: "call-x",
                  target: unknownRef,
                  inputs: {},
                },
              },
            },
          },
        ],
      } as unknown as FixedExecutionDescription,
      code: "invalid_description",
    },
  ];

  for (const entry of cases) {
    assertDescriptionRejected(
      entry.description,
      entry.code,
      entry.label,
      entry.seal ?? true,
    );
  }

  // NaN cannot be sealed by the JSON canonicalizer, so feed it directly to
  // the structural verifier with a well-formed fingerprint.
  const nanBudget = {
    ...base,
    fingerprint: `sha256:${"a".repeat(64)}`,
    budget: {
      request: base.budget.request,
      granted: {
        ...base.budget.granted,
        maxLoopIterations: Number.NaN,
      },
    },
  } as FixedExecutionDescription;
  assert.throws(
    () => verifyFixedDescription(nanBudget),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "invalid_description" &&
      String((error as { message?: unknown }).message).includes(
        "maxLoopIterations must be a non-negative safe integer",
      ),
    "NaN granted loop budget",
  );
});

test("budget helpers account cumulative calls, loops, depth, and effects", () => {
  const granted = fixedDescription().budget.granted;
  let state = createBudgetState();
  state = accountCall(state, granted);
  state = accountLoopIteration(state, granted);
  state = observeDepth(state, 2, granted);
  assert.equal(state.calls, 1);
  assert.equal(state.loopIterations, 1);
  assert.equal(state.maxDepthObserved, 2);

  const noLimit = reserveEffects(
    state,
    [{ effectKey: "item.wood", amount: 3 }],
    [],
  );
  assert.deepEqual(noLimit.effects["item.wood"], {
    reserved: 3,
    consumed: 0,
  });
  assert.throws(
    () =>
      reserveEffects(noLimit, [{ effectKey: "item.wood", amount: 1 }], [
        { effectKey: "item.wood", amount: 2 },
      ]),
    (error: unknown) =>
      (error as { code?: string }).code === "effect_budget_exhausted",
  );

  const settled = settleEffects(
    noLimit,
    [{ effectKey: "item.wood", amount: 3 }],
    [{ effectKey: "item.wood", amount: 2 }],
  );
  assert.deepEqual(settled.effects["item.wood"], {
    reserved: 0,
    consumed: 2,
  });
  const released = releaseEffects(settled, []);
  assert.deepEqual(released, settled);
  assert.deepEqual(totalConsumed(settled, []), [
    { effectKey: "item.wood", amount: 2 },
  ]);
  assert.deepEqual(totalConsumed(settled, [{ effectKey: "item.wood", amount: 1 }]), [
    { effectKey: "item.wood", amount: 3 },
  ]);
  assert.deepEqual(
    reservedDeclarations({
      ...settled,
      effects: { "item.wood": { reserved: 0, consumed: 2 } },
    }),
    [],
  );
  const unknownEntries = settleEffects(
    settled,
    [{ effectKey: "item.unknown", amount: 1 }],
    [{ effectKey: "item.new", amount: 2 }],
  );
  assert.deepEqual(unknownEntries.effects["item.new"], {
    reserved: 0,
    consumed: 2,
  });
  assert.equal(observeDepth(state, 1, granted).maxDepthObserved, 2);
  assert.deepEqual(
    totalConsumed(
      { ...state, effects: { zero: { reserved: 0, consumed: 0 } } },
      [],
    ),
    [],
  );
  assert.deepEqual(
    totalConsumed(settled, [
      { effectKey: "item.wood", amount: 1 },
      { effectKey: "item.wood", amount: 2 },
    ]),
    [{ effectKey: "item.wood", amount: 5 }],
  );
  assert.deepEqual(
    reserveEffects(
      state,
      [{ effectKey: "item.wood", amount: 1 }],
      [
        { effectKey: "item.wood", amount: 10 },
        { effectKey: "item.wood", amount: 20 },
      ],
    ).effects["item.wood"],
    { reserved: 1, consumed: 0 },
  );

  assert.throws(
    () => accountCall({ ...state, calls: granted.maxCalls }, granted),
    (error: unknown) => (error as { code?: string }).code === "budget_exhausted",
  );
  assert.throws(
    () =>
      accountLoopIteration(
        { ...state, loopIterations: granted.maxLoopIterations },
        granted,
      ),
    (error: unknown) => (error as { code?: string }).code === "budget_exhausted",
  );
  assert.throws(
    () => observeDepth(state, granted.maxDepth + 1, granted),
    (error: unknown) => (error as { code?: string }).code === "budget_exhausted",
  );
});

test("adapter identity helpers compare exact values", () => {
  const binding = { portId: "port", scopeId: "scope" };
  assert.equal(sameBinding(binding, { ...binding }), true);
  assert.equal(sameBinding(binding, { portId: "other", scopeId: "scope" }), false);
  assert.equal(
    sameImplementationIdentity(IMPLEMENTATION, { ...IMPLEMENTATION }),
    true,
  );
  assert.equal(
    sameImplementationIdentity(IMPLEMENTATION, {
      ...IMPLEMENTATION,
      implementationVersion: "2",
    }),
    false,
  );
  assert.equal(
    sameImplementationIdentity(IMPLEMENTATION, {
      ...IMPLEMENTATION,
      registrationId: "other",
    }),
    false,
  );
  assert.equal(
    sameImplementationIdentity(IMPLEMENTATION, {
      ...IMPLEMENTATION,
      providerRegistrationRevision: "other",
    }),
    false,
  );
  assert.equal(
    sameImplementationIdentity(IMPLEMENTATION, {
      ...IMPLEMENTATION,
      bindingKey: "other",
    }),
    false,
  );
  assert.equal(
    sameImplementationIdentity(IMPLEMENTATION, {
      ...IMPLEMENTATION,
      implementationId: "other",
    }),
    false,
  );
  const env = environment();
  assert.equal(sameEnvironment(env, { ...env }), true);
  assert.equal(
    sameEnvironment(env, { ...env, environmentRevision: "other" }),
    false,
  );
  assert.equal(
    sameEnvironment(env, { ...env, gameId: "other" }),
    false,
  );
  assert.equal(
    sameEnvironment(env, {
      ...env,
      gameVersion: { scheme: "other", value: env.gameVersion.value },
    }),
    false,
  );
});

async function materialFor(storeLabel: string) {
  const adapter = createFakeAdapter();
  const material = createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: `origin:${storeLabel}`,
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  return material;
}

test("file material store persists, reloads, lists pending, and removes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-exec-store-"));
  try {
    const store = createFileExecutionMaterialStore({ dataDir });
    const material = await materialFor("file");
    const created = await store.create(material);
    assert.equal(created.kind, "created");
    const running = {
      ...material,
      version: 1,
      updatedAt: 1_100,
      program: { ...material.program, phase: "running" as const },
    };
    await store.update(running, 0);

    const reloadedStore = createFileExecutionMaterialStore({ dataDir });
    const stored = await reloadedStore.get(material.materialRef);
    assert.equal(stored?.program.phase, "running");
    const pending = await reloadedStore.listPending(10);
    assert.equal(pending.length, 1);

    await reloadedStore.delete(material.materialRef);
    const secondStore = createFileExecutionMaterialStore({ dataDir });
    assert.equal(await secondStore.get(material.materialRef), null);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("corrupt material records fail closed with a persistence error", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-exec-corrupt-"));
  try {
    await writeFile(join(dataDir, "bad.json"), "{\"formatVersion\":1}", "utf8");
    const store = createFileExecutionMaterialStore({ dataDir });
    await assert.rejects(
      store.get("mat_missing"),
      (error: unknown) =>
        (error as { code?: string }).code === "persistence_failure",
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("material store keeps one execution id bound to one material", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const adapter = createFakeAdapter();
  const build = (idempotencyKey: string) => {
    const materialRef = deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey,
    });
    return createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: ORIGIN,
      description: fixedDescription(),
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    });
  };
  const first = build("origin:bind-a");
  const second = build("origin:bind-b");
  await store.create(first);
  await store.create(second);

  const link = (material: typeof first) => ({
    ...material,
    executionId: "exec-bound",
    version: 1,
    updatedAt: 1_100,
  });
  await store.update(link(first), 0);
  await assert.rejects(
    store.update(link(second), 0),
    (error: unknown) =>
      (error as { code?: string }).code === "material_conflict",
  );

  const conflict = await store.create({
    ...build("origin:bind-c"),
    executionId: "exec-bound",
  });
  assert.equal(conflict.kind, "conflict");

  const found = await store.findByExecutionId("exec-bound");
  assert.equal(
    found?.materialRef,
    first.materialRef,
    "the original owner remains addressable",
  );
  const unbound = await store.get(second.materialRef);
  assert.equal(
    unbound?.executionId,
    null,
    "the rejected material stays unbound",
  );
});

test("in-memory material store rejects cross-invocation reuse and unknown updates", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const material = await materialFor("memory");
  await store.create(material);
  const conflicting = {
    ...material,
    descriptionFingerprint: `sha256:${"d".repeat(64)}`,
  };
  const result = await store.create(conflicting);
  assert.equal(result.kind, "conflict");
  const unknown = await materialFor("memory-unknown");
  await assert.rejects(
    store.update(
      {
        ...unknown,
        version: 1,
        updatedAt: 1_100,
      },
      0,
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "material_missing",
  );
});

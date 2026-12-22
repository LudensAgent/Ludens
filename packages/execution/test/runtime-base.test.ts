import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
  serializeReport,
} from "@ludensagent/execution";
import type {
  AdapterEffectDeclaration,
  ExecutionMaterialStore,
  SkillAdapterPort,
  SkillGrantAuthority,
} from "@ludensagent/execution";
import {
  BASE_REF,
  allowAllGrants,
  completedResult,
  createFakeAdapter,
  denyAllGrants,
  derivedFixedDescription,
  environment,
  fixedDescription,
  irFixedDescription,
  sealDescription,
  waitForStatus,
} from "./helpers.ts";

const ORIGIN = {
  sessionId: "session-1",
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
} as const;

const SESSION_ID = ORIGIN.sessionId;

interface StartOptions {
  readonly executionId?: string;
  readonly description?: ReturnType<typeof fixedDescription>;
  readonly adapter?: SkillAdapterPort;
  readonly grantAuthority?: SkillGrantAuthority;
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  readonly environmentOverride?: ReturnType<typeof environment>;
  readonly materialBinding?: { readonly portId: string; readonly scopeId: string };
}

async function startExecution(
  runtime: ReturnType<typeof createSkillExecutionRuntime>,
  store: ExecutionMaterialStore,
  options: StartOptions = {},
) {
  const executionId = options.executionId ?? "exec-1";
  const adapter = options.adapter ?? createFakeAdapter().port;
  const description = options.description ?? fixedDescription();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION_ID,
    idempotencyKey: `origin:${executionId}`,
  });
  const material = createExecutionMaterial({
    materialRef,
    sessionId: SESSION_ID,
    origin: { ...ORIGIN, toolCallId: `${ORIGIN.toolCallId}-${executionId}` },
    description,
    binding: options.materialBinding ?? adapter.binding,
    environment: options.environmentOverride ?? environment(),
    clock: () => 1_000,
  });
  await store.create(material);
  const outcome = await runtime.start({
    executionId,
    materialRef,
    adapter,
    ...(options.grantAuthority === undefined
      ? { grantAuthority: allowAllGrants }
      : { grantAuthority: options.grantAuthority }),
    ...(options.effectLimits === undefined
      ? {}
      : { effectLimits: options.effectLimits }),
  });
  return { executionId, materialRef, material, outcome };
}

function runtimeFixture() {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({
    store,
    clock: () => 2_000,
  });
  return { store, runtime };
}

test("material creation and the runtime use default clocks", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store });
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION_ID,
    idempotencyKey: "origin:default-clock",
  });
  const createdBefore = Date.now();
  const material = createExecutionMaterial({
    materialRef,
    sessionId: SESSION_ID,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
  });
  const createdAfter = Date.now();
  assert.ok(material.createdAt >= createdBefore);
  assert.ok(material.createdAt <= createdAfter);
  await store.create(material);
  const startedBefore = Date.now();
  await runtime.start({
    executionId: "exec-default-clock",
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  const status = await waitForStatus(runtime, "exec-default-clock", "completed");
  const finishedAfter = Date.now();
  assert.ok((status?.updatedAt ?? 0) >= startedBefore);
  assert.ok((status?.updatedAt ?? 0) <= finishedAfter);
  await runtime.shutdown();
});

test("base root executes through the Adapter Port and reports bounded facts", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter();
  const { executionId, outcome } = await startExecution(runtime, store, {
    adapter: adapter.port,
  });

  assert.equal(outcome.kind, "accepted");
  const status = await waitForStatus(runtime, executionId, "completed");
  assert.equal(status?.completeness, "complete");
  assert.deepEqual(status?.resultRefs.length, 1);
  assert.equal(adapter.invocations.length, 1);

  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.status, "completed");
  assert.equal(material?.report.startedAt, 2_000);
  assert.equal(material?.report.calls.length, 1);
  assert.equal(material?.report.calls[0]?.ref.skillId, BASE_REF.skillId);
  assert.equal(material?.report.expectedEffects.length, 0);
  assert.equal(material?.program.calls.root?.status, "completed");
  assert.equal(material?.program.pendingOperation, undefined);

  const page = await runtime.readResult({
    executionId,
    sessionId: SESSION_ID,
    maxBytes: 120,
  });
  assert.equal(page.complete, false);
  assert.ok(page.cursor !== undefined);
  assert.equal(page.truncated, true);
  assert.match(page.sha256, /^sha256:[0-9a-f]{64}$/);

  let assembled = page.content;
  let cursor: string | undefined = page.cursor;
  while (cursor !== undefined) {
    const next = await runtime.readResult({
      executionId,
      sessionId: SESSION_ID,
      cursor,
      maxBytes: 120,
    });
    assembled += next.content;
    cursor = next.cursor;
  }
  assert.ok(assembled.includes("\"root\""));
  assert.ok(assembled.includes("\"status\":\"completed\""));
  await runtime.shutdown();
});

test("result pages keep UTF-8 boundaries and reassemble byte-identically", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter({
    result: {
      operationId: "op",
      status: "completed",
      summary: "completed",
      observedAt: 1_000,
      evidence: [],
      consumedEffects: [],
      effectsKnown: true,
      output: { text: "执行结果：成功 🚀🌲 café" },
    },
  });
  const { executionId } = await startExecution(runtime, store, {
    adapter: adapter.port,
  });
  await waitForStatus(runtime, executionId, "completed");
  const stored = await store.findByExecutionId(executionId);
  const expected = serializeReport(stored!);
  const expectedBytes = Buffer.from(expected, "utf8");

  const probe = await runtime.readResult({
    executionId,
    sessionId: SESSION_ID,
    maxBytes: 64,
  });
  const executionKey = createHash("sha256")
    .update(executionId, "utf8")
    .digest("hex");
  const forge = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const forgeCursor = (offset: number) =>
    forge({
      version: 1,
      executionKey,
      reportHash: probe.sha256,
      offset,
    });
  const midCharacter = expectedBytes.findIndex(
    (byte) => (byte & 0xc0) === 0x80,
  );
  assert.ok(midCharacter > 0);
  for (const offset of [midCharacter, expectedBytes.length]) {
    await assert.rejects(
      runtime.readResult({
        executionId,
        sessionId: SESSION_ID,
        cursor: forgeCursor(offset),
      }),
      (error: unknown) =>
        (error as { code?: string }).code === "invalid_input",
      `forged offset ${offset}`,
    );
  }
  const malformedCursors = [
    { version: 1, executionKey, reportHash: probe.sha256, offset: "0" },
    { version: 1, executionKey, reportHash: probe.sha256, offset: -1 },
    { version: 1, executionKey, reportHash: probe.sha256, offset: 1.5 },
    { version: 1, executionKey, reportHash: probe.sha256 },
    { version: 1, executionKey, offset: 0 },
    { version: 1, reportHash: probe.sha256, offset: 0 },
  ];
  for (const value of malformedCursors) {
    await assert.rejects(
      runtime.readResult({
        executionId,
        sessionId: SESSION_ID,
        cursor: forge(value),
      }),
      (error: unknown) =>
        (error as { code?: string }).code === "invalid_input",
      JSON.stringify(value),
    );
  }

  for (const maxBytes of [1, 2, 3, 5, 7, 64]) {
    const first = await runtime.readResult({
      executionId,
      sessionId: SESSION_ID,
      maxBytes,
    });
    let assembled = first.content;
    let page = first;
    let pages = 1;
    assert.equal(page.content.includes("�"), false, `page 1 at ${maxBytes}`);
    assert.equal(page.byteLength, Buffer.byteLength(page.content, "utf8"));
    while (page.cursor !== undefined) {
      page = await runtime.readResult({
        executionId,
        sessionId: SESSION_ID,
        cursor: page.cursor,
        maxBytes,
      });
      pages += 1;
      assert.equal(
        page.content.includes("�"),
        false,
        `page ${pages} at ${maxBytes}`,
      );
      assert.equal(page.byteLength, Buffer.byteLength(page.content, "utf8"));
      assembled += page.content;
    }
    assert.equal(page.complete, true, `complete at ${maxBytes}`);
    assert.equal(page.truncated, false, `truncated at ${maxBytes}`);
    assert.equal(assembled, expected, `reassembly at ${maxBytes}`);
    assert.deepEqual(
      [...Buffer.from(assembled, "utf8")],
      [...expectedBytes],
      `bytes at ${maxBytes}`,
    );
    if (maxBytes < expectedBytes.length) {
      assert.ok(pages > 1, `pagination at ${maxBytes}`);
    }
  }
  await runtime.shutdown();
});

test("long execution ids keep cursors bounded and pages readable", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter();
  const executionId = `exec-${"x".repeat(300)}`;
  await startExecution(runtime, store, {
    executionId,
    adapter: adapter.port,
  });
  await waitForStatus(runtime, executionId, "completed");
  const stored = await store.findByExecutionId(executionId);
  const expected = serializeReport(stored!);
  const first = await runtime.readResult({
    executionId,
    sessionId: SESSION_ID,
    maxBytes: 64,
  });
  assert.ok(first.cursor !== undefined);
  assert.ok(first.cursor.length <= 512);
  let assembled = first.content;
  let page = first;
  while (page.cursor !== undefined) {
    page = await runtime.readResult({
      executionId,
      sessionId: SESSION_ID,
      cursor: page.cursor,
      maxBytes: 64,
    });
    assembled += page.content;
  }
  assert.equal(assembled, expected);
  await runtime.shutdown();
});

test("a rejected Adapter operation fails the execution without inventing effects", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter({
    result: {
      operationId: "op",
      status: "rejected",
      summary: "the target is not reachable",
      observedAt: 1_000,
      evidence: [],
      consumedEffects: [],
      effectsKnown: true,
      error: { code: "unreachable", message: "the target is not reachable" },
    },
  });
  const { executionId } = await startExecution(runtime, store, {
    adapter: adapter.port,
  });
  const status = await waitForStatus(runtime, executionId, "failed");
  assert.equal(status?.error?.code, "unreachable");
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.report.calls[0]?.status, "rejected");
  assert.deepEqual(material?.report.observedEffects, []);
  await runtime.shutdown();
});

test("an unknown operation is not replayed on a later start", async () => {
  const { store, runtime } = runtimeFixture();
  const unknown = createFakeAdapter({
    result: {
      operationId: "op",
      status: "unknown",
      summary: "no receipt",
      observedAt: 1_000,
      evidence: [],
      consumedEffects: [{ effectKey: "item.wood", amount: 1 }],
      effectsKnown: false,
    },
  });
  const { executionId } = await startExecution(runtime, store, {
    adapter: unknown.port,
  });
  await waitForStatus(runtime, executionId, "unknown");
  assert.equal(unknown.invocations.length, 1);

  const replay = createFakeAdapter();
  const material = await store.findByExecutionId(executionId);
  assert.ok(material !== null);
  const outcome = await runtime.start({
    executionId,
    materialRef: material.materialRef,
    adapter: replay.port,
    grantAuthority: allowAllGrants,
  });
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "unknown");
  }
  assert.equal(replay.invocations.length, 0);
  await runtime.shutdown();
});

test("start without a trusted grant authority is rejected before dispatch", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION_ID,
    idempotencyKey: "origin:no-grant-authority",
  });
  await store.create(
    createExecutionMaterial({
      materialRef,
      sessionId: SESSION_ID,
      origin: ORIGIN,
      description: fixedDescription(),
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    }),
  );
  const outcome = await runtime.start({
    executionId: "exec-no-grant-authority",
    materialRef,
    adapter: adapter.port,
  });
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind === "rejected") {
    assert.equal(outcome.code, "permission_denied");
  }
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("admission rejects binding, environment, implementation, and grant mismatches", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly description?: ReturnType<typeof fixedDescription>;
    readonly adapter: SkillAdapterPort;
    readonly grantAuthority?: SkillGrantAuthority;
    readonly materialBinding?: {
      readonly portId: string;
      readonly scopeId: string;
    };
    readonly expectedCode: string;
  }> = [
    {
      label: "binding mismatch",
      adapter: createFakeAdapter({
        binding: { portId: "other-port", scopeId: "other-scope" },
      }).port,
      materialBinding: { portId: "port.test", scopeId: "s1" },
      expectedCode: "binding_mismatch",
    },
    {
      label: "stale environment",
      adapter: createFakeAdapter({
        environment: environment({ environmentRevision: "env-r2" }),
      }).port,
      expectedCode: "stale_environment",
    },
    {
      label: "missing implementation",
      adapter: createFakeAdapter({ implementation: null }).port,
      expectedCode: "binding_unavailable",
    },
    {
      label: "denied grant",
      adapter: createFakeAdapter().port,
      grantAuthority: denyAllGrants,
      expectedCode: "permission_denied",
    },
  ];

  for (const entry of cases) {
    const { store, runtime } = runtimeFixture();
    const { outcome } = await startExecution(runtime, store, {
      adapter: entry.adapter,
      ...(entry.grantAuthority === undefined
        ? {}
        : { grantAuthority: entry.grantAuthority }),
      ...(entry.description === undefined
        ? {}
        : { description: entry.description }),
      ...(entry.materialBinding === undefined
        ? {}
        : { materialBinding: entry.materialBinding }),
    });
    assert.equal(outcome.kind, "rejected", entry.label);
    if (outcome.kind === "rejected") {
      assert.equal(outcome.code, entry.expectedCode, entry.label);
    }
    await runtime.shutdown();
  }
});

test("a base root records its Adapter action outside the IR call-site budget", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter();
  const { executionId } = await startExecution(runtime, store, {
    adapter: adapter.port,
    description: fixedDescription({
      budget: { maxCalls: 0, maxLoopIterations: 0, maxDepth: 1 },
    }),
  });
  await waitForStatus(runtime, executionId, "completed");
  assert.equal(adapter.invocations.length, 1);
  const material = await store.findByExecutionId(executionId);
  assert.equal(material?.budget.calls, 1);
  assert.equal(material?.report.calls.length, 1);
  await runtime.shutdown();
});

test("a resumed base root reuses its completed call evidence", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter();
  const executionId = "exec-base-resume";
  const materialRef = deriveMaterialRef({
    sessionId: SESSION_ID,
    idempotencyKey: `origin:${executionId}`,
  });
  const base = createExecutionMaterial({
    materialRef,
    sessionId: SESSION_ID,
    origin: { ...ORIGIN, toolCallId: `${ORIGIN.toolCallId}-${executionId}` },
    description: fixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  await store.create({
    ...base,
    program: {
      ...base.program,
      calls: {
        root: {
          path: "root",
          callId: "root",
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
  });
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  await waitForStatus(runtime, executionId, "completed");
  assert.equal(adapter.invocations.length, 0);
  const stored = await store.findByExecutionId(executionId);
  assert.deepEqual(stored?.report.output, { gathered: 9 });
  await runtime.shutdown();
});

test("a resumed base root respects terminal memo outcomes", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly status: "completed" | "unknown" | "cancelled" | "failed";
    readonly expected: "completed" | "unknown" | "cancelled" | "failed";
    readonly withError?: boolean;
  }> = [
    { label: "unknown memo", status: "unknown", expected: "unknown" },
    { label: "cancelled memo", status: "cancelled", expected: "cancelled" },
    { label: "failed memo", status: "failed", expected: "failed" },
    {
      label: "failed memo without error detail",
      status: "failed",
      expected: "failed",
      withError: false,
    },
    {
      label: "completed memo without output",
      status: "completed",
      expected: "completed",
    },
  ];
  for (const [index, entry] of cases.entries()) {
    const { store, runtime } = runtimeFixture();
    const adapter = createFakeAdapter();
    const executionId = `exec-base-memo-${index}`;
    const materialRef = deriveMaterialRef({
      sessionId: SESSION_ID,
      idempotencyKey: `origin:${executionId}`,
    });
    const base = createExecutionMaterial({
      materialRef,
      sessionId: SESSION_ID,
      origin: ORIGIN,
      description: fixedDescription(),
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    });
    await store.create({
      ...base,
      program: {
        ...base.program,
        calls: {
          root: {
            path: "root",
            callId: "root",
            ref: BASE_REF,
            status: entry.status,
            summary: `previously ${entry.status}`,
            observedAt: 1_000,
            evidence: [],
            consumedEffects: [],
            effectsKnown: false,
            ...(entry.withError === false
              ? {}
              : { error: { code: "previous", message: "previous" } }),
          },
        },
      },
    });
    await runtime.start({
      executionId,
      materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    });
    const status = await waitForStatus(runtime, executionId, entry.expected);
    assert.equal(adapter.invocations.length, 0, entry.label);
    if (entry.status === "failed" && entry.withError === false) {
      assert.equal(status?.error?.code, "operation_recovered", entry.label);
    }
    if (entry.status === "completed") {
      const stored = await store.findByExecutionId(executionId);
      assert.equal(stored?.report.output, undefined, entry.label);
    }
    await runtime.shutdown();
  }
});

test("IR call budget rejection happens before any Adapter invocation", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter();
  const base = derivedFixedDescription();
  const { fingerprint: _fingerprint, ...body } = base;
  const description = sealDescription({
    ...body,
    budget: {
      request: { ...base.budget.request, maxCalls: 0 },
      granted: { ...base.budget.granted, maxCalls: 0 },
    },
  });
  const { executionId } = await startExecution(runtime, store, {
    adapter: adapter.port,
    description,
  });
  const status = await waitForStatus(runtime, executionId, "failed");
  assert.equal(status?.error?.code, "budget_exhausted");
  assert.equal(adapter.invocations.length, 0);
  await runtime.shutdown();
});

test("budget exhaustion after Adapter reservation settles the reservation", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 1 }],
    reserveEffect: async () => ({ kind: "reserved" }),
    settleEffect: async () => undefined,
  });
  const base = derivedFixedDescription();
  const { fingerprint: _fingerprint, ...body } = base;
  const description = sealDescription({
    ...body,
    budget: {
      request: { ...base.budget.request, maxCalls: 0 },
      granted: { ...base.budget.granted, maxCalls: 0 },
    },
  });
  const { executionId } = await startExecution(runtime, store, {
    adapter: adapter.port,
    description,
  });
  const status = await waitForStatus(runtime, executionId, "failed");
  assert.equal(status?.error?.code, "budget_exhausted");
  assert.equal(adapter.invocations.length, 0);
  assert.equal(adapter.reservations.length, 1);
  assert.equal(adapter.settlements.length, 1);
  const material = await store.findByExecutionId(executionId);
  assert.deepEqual(material?.budget.effects, {});
  assert.equal(material?.budget.calls, 0);
  await runtime.shutdown();
});

test("effect reservation rejects over-limit effects before dispatch", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter({
    effects: [{ effectKey: "item.wood", amount: 2 }],
  });
  const { executionId } = await startExecution(runtime, store, {
    adapter: adapter.port,
    effectLimits: [{ effectKey: "item.wood", amount: 1 }],
  });
  const status = await waitForStatus(runtime, executionId, "failed");
  assert.equal(status?.error?.code, "effect_budget_exhausted");
  assert.equal(adapter.invocations.length, 0);
  const material = await store.findByExecutionId(executionId);
  assert.deepEqual(material?.budget.effects, {});
  assert.equal(material?.budget.calls, 0);
  await runtime.shutdown();
});

test("result reads require the owning session", async () => {
  const { store, runtime } = runtimeFixture();
  const adapter = createFakeAdapter();
  const { executionId } = await startExecution(runtime, store, {
    adapter: adapter.port,
  });
  await waitForStatus(runtime, executionId, "completed");
  await assert.rejects(
    runtime.readResult({ executionId, sessionId: "session-2" }),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "result_unavailable",
  );
  await runtime.shutdown();
});

test("material store enforces immutable identity and version advance", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const adapter = createFakeAdapter();
  const description = fixedDescription();
  const materialRef = deriveMaterialRef({
    sessionId: SESSION_ID,
    idempotencyKey: "origin:store",
  });
  const material = createExecutionMaterial({
    materialRef,
    sessionId: SESSION_ID,
    origin: ORIGIN,
    description,
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
  const created = await store.create(material);
  assert.equal(created.kind, "created");
  const repeated = await store.create(material);
  assert.equal(repeated.kind, "existing");

  const wrongVersion: typeof material = {
    ...material,
    updatedAt: 1_100,
  };
  await assert.rejects(store.update(wrongVersion, 0));

  const next: typeof material = {
    ...material,
    version: 1,
    updatedAt: 1_100,
    program: { ...material.program, phase: "running" },
  };
  await store.update(next, 0);
  const stored = await store.get(materialRef);
  assert.equal(stored?.program.phase, "running");
});

test("terminal summaries include compact verified outcome details and bound large outputs", async () => {
  const { store, runtime } = runtimeFixture();
  try {
    // 1. Completed execution includes call summary and verified output JSON.
    const movedAdapter = createFakeAdapter({
      result: {
        operationId: "op",
        status: "completed",
        summary: "Moved 4.06 blocks southwest",
        output: { movedBlocks: 4.06, finalPosition: { x: -12, y: 64, z: 8 } },
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      },
    });
    const moved = await startExecution(runtime, store, {
      adapter: movedAdapter.port,
      executionId: "exec-outcome-completed",
    });
    const movedStatus = await waitForStatus(runtime, moved.executionId, "completed");
    assert.match(movedStatus?.summary ?? "", /Moved 4\.06 blocks southwest/);
    assert.match(movedStatus?.summary ?? "", /output=\{"movedBlocks":4\.06/);

    // 1b. Medium structured output (> 560 chars, <= 1600 chars) fits inline without omitting fields.
    const mediumAdapter = createFakeAdapter({
      result: {
        operationId: "op",
        status: "completed",
        summary: "Inspected workstation",
        output: {
          station: "furnace",
          inputSlot: "raw_iron x12",
          fuelSlot: "coal x6",
          outputSlot: "iron_ingot x4",
          detail: `${"m".repeat(1_100)} OUTPUT_1200_TAIL`,
        },
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      },
    });
    const medium = await startExecution(runtime, store, {
      adapter: mediumAdapter.port,
      executionId: "exec-outcome-medium",
    });
    const mediumStatus = await waitForStatus(runtime, medium.executionId, "completed");
    assert.match(mediumStatus?.summary ?? "", /"outputSlot":"iron_ingot x4"/);
    assert.match(mediumStatus?.summary ?? "", /OUTPUT_1200_TAIL/);
    assert.doesNotMatch(mediumStatus?.summary ?? "", /omitted/);

    // 2. Oversized plain-object output (> 1600 chars) selects bounded fields instead of dropping everything.
    const largeAdapter = createFakeAdapter({
      result: {
        operationId: "op",
        status: "completed",
        summary: "Scanned area",
        output: {
          movedBlocks: 1.5,
          stopReason: "arrived",
          hugeBlob: "x".repeat(1_700),
        },
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      },
    });
    const large = await startExecution(runtime, store, {
      adapter: largeAdapter.port,
      executionId: "exec-outcome-large",
    });
    const largeStatus = await waitForStatus(runtime, large.executionId, "completed");
    assert.match(largeStatus?.summary ?? "", /"movedBlocks":1\.5/);
    assert.match(largeStatus?.summary ?? "", /"stopReason":"arrived"/);
    assert.match(largeStatus?.summary ?? "", /\(\+1 field omitted\)/);
    assert.ok((largeStatus?.summary.length ?? 0) < 400);

    // 2b. On overflowing plain objects, domain fields pack ahead of leading
    // lifecycle/status keys instead of being pushed into `fields omitted`.
    const overflowEnvelopeAdapter = createFakeAdapter({
      result: {
        operationId: "op",
        status: "completed",
        summary: "Produced 4 items",
        output: {
          status: "completed",
          accepted: true,
          started: true,
          observedOutcome: "confirmed",
          attribution: "exact_target_effect",
          effectsKnown: true,
          produced: "item_a",
          count: 4,
          hugeDetail: "z".repeat(1_700),
        },
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      },
    });
    const enveloped = await startExecution(runtime, store, {
      adapter: overflowEnvelopeAdapter.port,
      executionId: "exec-outcome-envelope",
    });
    const envelopedStatus = await waitForStatus(runtime, enveloped.executionId, "completed");
    assert.match(envelopedStatus?.summary ?? "", /"produced":"item_a"/);
    assert.match(envelopedStatus?.summary ?? "", /"count":4/);
    assert.match(envelopedStatus?.summary ?? "", /\(\+1 field omitted\)/);

    // 2c. Small plain objects (including domain `status`), non-plain `toJSON()`
    // objects, arrays, oversized arrays, primitives, and non-serializable
    // outputs are handled cleanly without silently dropping facts.
    const outputCases: ReadonlyArray<{
      readonly label: string;
      readonly executionId: string;
      readonly output: unknown;
      readonly expectMatch?: RegExp;
      readonly expectAbsent?: RegExp;
    }> = [
      {
        label: "small domain status preserved verbatim",
        executionId: "exec-outcome-small-status",
        output: { status: "idle" },
        expectMatch: /output=\{"status":"idle"\}/,
      },
      {
        label: "toJSON object (Date) preserved via JSON.stringify",
        executionId: "exec-outcome-date",
        output: new Date("2026-01-01T00:00:00.000Z"),
        expectMatch: /output="2026-01-01T00:00:00\.000Z"/,
      },
      {
        label: "compact array output serialized",
        executionId: "exec-outcome-array",
        output: ["a", "b"],
        expectMatch: /output=\["a","b"\]/,
      },
      {
        label: "oversized array truncated cleanly",
        executionId: "exec-outcome-big-array",
        output: Array.from({ length: 200 }, (_, idx) => `item_${idx}`),
        expectMatch: /output=\["item_0".*\.{3}/,
      },
      {
        label: "oversized single domain field falls back to bounded text",
        executionId: "exec-outcome-single-blob",
        output: { hugeBlob: "y".repeat(1_700) },
        expectMatch: /output=\{"hugeBlob":"y+\.{3}/,
      },
      {
        label: "overflowing plain object with >24 small fields caps kept fields at 24",
        executionId: "exec-outcome-max-fields",
        output: {
          ...Object.fromEntries(
            Array.from({ length: 26 }, (_, idx) => [`f${idx}`, idx]),
          ),
          hugeTail: "w".repeat(1_700),
        },
        expectMatch: /"f23":23\} \(\+3 fields omitted\)/,
        expectAbsent: /"f24":24/,
      },
      {
        label: "non-serializable value omitted cleanly",
        executionId: "exec-outcome-bigint",
        output: BigInt(42),
        expectAbsent: /output=/,
      },
      {
        label: "duplicate output.summary is omitted in favor of distinct domain fields",
        executionId: "exec-outcome-dedupe-summary",
        output: {
          summary: "Case duplicate output.summary is omitted in favor of distinct domain fields",
          counts: { total: 9, observed: 6, occluded: 3 },
          cells: Array.from({ length: 60 }, (_, idx) => ({ id: idx, status: "occluded" })),
        },
        expectMatch: /output=\{"counts":\{"total":9,"observed":6,"occluded":3\}\} \(\+1 field omitted\)/,
        expectAbsent: /output=\{.*"summary":/,
      },
      {
        label: "output containing only a duplicated summary omits redundant suffix",
        executionId: "exec-outcome-dedupe-only-summary",
        output: {
          summary: "Case output containing only a duplicated summary omits redundant suffix",
        },
        expectAbsent: /output=/,
      },
      {
        label: "distinct output.summary that adds facts beyond call summary is preserved",
        executionId: "exec-outcome-distinct-summary",
        output: { summary: "extra structured note" },
        expectMatch: /output=\{"summary":"extra structured note"\}/,
      },
    ];
    for (const testCase of outputCases) {
      const caseAdapter = createFakeAdapter({
        result: {
          operationId: "op",
          status: "completed",
          summary: `Case ${testCase.label}`,
          output: testCase.output,
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        },
      });
      const startedCase = await startExecution(runtime, store, {
        adapter: caseAdapter.port,
        executionId: testCase.executionId,
      });
      const status = await waitForStatus(
        runtime,
        startedCase.executionId,
        "completed",
      );
      if (testCase.expectMatch !== undefined) {
        assert.match(status?.summary ?? "", testCase.expectMatch, testCase.label);
      }
      if (testCase.expectAbsent !== undefined) {
        assert.doesNotMatch(
          status?.summary ?? "",
          testCase.expectAbsent,
          testCase.label,
        );
      }
    }

    // 2d. Rich single-step observation summaries (>300 chars, <=3200 chars) are
    // preserved without mid-field truncation, while unbounded summaries stay capped.
    const richSummaryCases: ReadonlyArray<{
      readonly label: string;
      readonly executionId: string;
      readonly summary: string;
      readonly expectContains: string;
      readonly expectTruncated: boolean;
    }> = [
      {
        label: "520-char inspection summary with trailing occlusion diagnostics stays intact",
        executionId: "exec-outcome-rich-summary",
        summary: `scan_report ${"block_a(x=1) ".repeat(34)}blocked_by=[stone@(-41,83,82)x2]`,
        expectContains: "blocked_by=[stone@(-41,83,82)x2]",
        expectTruncated: false,
      },
      {
        label: "2400-char coverage summary with trailing 2D map and gaps stays intact",
        executionId: "exec-outcome-coverage-summary",
        summary: `spatial.query (coverage the_nether): ${"gap ".repeat(580)}\n2D map (cell=64m):\n.:o#@#:  Z=0`,
        expectContains: ".:o#@#:  Z=0",
        expectTruncated: false,
      },
      {
        label: "3400-char oversized summary still truncates cleanly within 3200-char bound",
        executionId: "exec-outcome-oversized-summary",
        summary: `scan_report ${"v".repeat(3_400)} TAIL_MARKER`,
        expectContains: "...",
        expectTruncated: true,
      },
    ];
    for (const testCase of richSummaryCases) {
      const richAdapter = createFakeAdapter({
        result: {
          operationId: "op",
          status: "completed",
          summary: testCase.summary,
          output: {
            summary: testCase.summary,
            counts: { observed: 6, occluded: 3 },
          },
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        },
      });
      const startedRich = await startExecution(runtime, store, {
        adapter: richAdapter.port,
        executionId: testCase.executionId,
      });
      const richStatus = await waitForStatus(
        runtime,
        startedRich.executionId,
        "completed",
      );
      const text = richStatus?.summary ?? "";
      assert.ok(
        text.includes(testCase.expectContains),
        `${testCase.label}: expected ${testCase.expectContains} in ${text}`,
      );
      if (testCase.expectTruncated) {
        assert.ok(!text.includes("TAIL_MARKER"), `${testCase.label}: tail must be clipped`);
        assert.ok(text.length < 3_300, `${testCase.label}: summary must stay bounded`);
      } else {
        assert.ok(!text.includes("..."), `${testCase.label}: rich summary should not truncate`);
      }
    }

    // 3. Cancelled execution includes adapter call summary and verified output.
    const cancelledAdapter = createFakeAdapter({
      result: {
        operationId: "op",
        status: "cancelled",
        summary: "Stopped mid-step after 0.5 blocks",
        output: { movedBlocks: 0.5 },
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      },
    });
    const cancelled = await startExecution(runtime, store, {
      adapter: cancelledAdapter.port,
      executionId: "exec-outcome-cancelled",
    });
    const cancelledStatus = await waitForStatus(runtime, cancelled.executionId, "cancelled");
    assert.match(cancelledStatus?.summary ?? "", /Stopped mid-step after 0\.5 blocks/);
    assert.match(cancelledStatus?.summary ?? "", /"movedBlocks":0\.5/);

    // 4. Failed execution preserves error code/message (up to 1200 chars), distinct call summary, and compact output.
    const failedDetailCases: ReadonlyArray<{
      readonly label: string;
      readonly executionId: string;
      readonly errorMessage: string;
      readonly callSummary: string;
      readonly assertText: (text: string) => void;
    }> = [
      {
        label: "short failure preserves error message, distinct call summary, and output",
        executionId: "exec-outcome-failed",
        errorMessage: "solid wall ahead",
        callSummary: "Blocked after partial move",
        assertText: (text) => {
          assert.match(text, /blocked: solid wall ahead/);
          assert.match(text, /Blocked after partial move/);
          assert.match(text, /"movedBlocks":0\.42/);
        },
      },
      {
        label: "800-char failure detail stays intact without 300-char truncation",
        executionId: "exec-outcome-failed-800",
        errorMessage: `path_blocked ${"r".repeat(770)} FAILURE_TAIL_800`,
        callSummary: "blocked_step",
        assertText: (text) => {
          assert.ok(text.includes("FAILURE_TAIL_800"), text);
          assert.ok(!text.includes("..."), text);
        },
      },
      {
        label: "1400-char failure detail truncates cleanly at 1200 chars",
        executionId: "exec-outcome-failed-1400",
        errorMessage: `path_blocked ${"q".repeat(1_380)} FAILURE_TAIL_1400`,
        callSummary: "blocked_step",
        assertText: (text) => {
          assert.ok(text.includes(`path_blocked ${"q".repeat(1_184)}...`), text);
          assert.ok(!text.includes("FAILURE_TAIL_1400"), text);
          assert.ok(!text.includes("q".repeat(1_185)), text);
        },
      },
    ];
    for (const testCase of failedDetailCases) {
      const failedAdapter = createFakeAdapter({
        result: {
          operationId: "op",
          status: "failed",
          summary: testCase.callSummary,
          output: { movedBlocks: 0.42, stopReason: "blocked" },
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
          error: { code: "blocked", message: testCase.errorMessage },
        },
      });
      const failed = await startExecution(runtime, store, {
        adapter: failedAdapter.port,
        executionId: testCase.executionId,
      });
      const failedStatus = await waitForStatus(runtime, failed.executionId, "failed");
      testCase.assertText(failedStatus?.summary ?? "");
    }
  } finally {
    await runtime.shutdown();
  }
});

test("runtime forwards executionId to adapter invoke across single calls, multi-step sequences, and separate executions", async () => {
  const { store, runtime } = runtimeFixture();
  try {
    const seen: Array<{ readonly executionId: string | undefined; readonly operationId: string }> = [];
    const adapter = createFakeAdapter({
      async invoke(request) {
        seen.push({ executionId: request.executionId, operationId: request.operationId });
        return completedResult(request.operationId);
      },
    });

    const single = await startExecution(runtime, store, {
      adapter: adapter.port,
      executionId: "exec-single-id",
    });
    await waitForStatus(runtime, single.executionId, "completed");

    const seqDesc = irFixedDescription(
      {
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: {
          type: "sequence",
          steps: [
            { type: "call", callId: "step_1", target: BASE_REF, inputs: {} },
            { type: "call", callId: "step_2", target: BASE_REF, inputs: {} },
          ],
        },
        outputs: {},
      },
      [BASE_REF],
    );
    const seq = await startExecution(runtime, store, {
      adapter: adapter.port,
      executionId: "exec-sequence-id",
      description: seqDesc,
    });
    await waitForStatus(runtime, seq.executionId, "completed");

    assert.equal(seen.length, 3);
    assert.equal(seen[0]?.executionId, "exec-single-id");
    assert.equal(seen[1]?.executionId, "exec-sequence-id");
    assert.equal(seen[2]?.executionId, "exec-sequence-id");
    assert.notEqual(seen[1]?.operationId, seen[2]?.operationId);
  } finally {
    await runtime.shutdown();
  }
});

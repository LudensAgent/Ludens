import assert from "node:assert/strict";
import test from "node:test";
import type { FixedExecutionDescription } from "@ludensagent/capabilities/resolution/fixed-description";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
} from "@ludensagent/execution";
import {
  allowAllGrants,
  BASE_REF,
  completedResult,
  createFakeAdapter,
  derivedFixedDescription,
  environment,
  IMPLEMENTATION,
  nestedIrFixedDescription,
  NESTED_CHILD_REF,
  sealDescription,
  waitForStatus,
} from "./helpers.ts";

const objectSchema = { type: "object", fields: {}, additional: true } as const;
function withJs(
  description: FixedExecutionDescription,
  skillId: string,
  code: string,
  verify?: string,
  maxCalls = 8,
) {
  const { fingerprint, ...body } = description;
  const nodes = description.nodes.map((node) => {
    if (node.ref.skillId !== skillId || node.kind !== "derived") return node;
    const target = description.edges.find(
      (edge) => edge.from.skillId === skillId,
    )!.to;
    return {
      ...node,
      derived: {
        kind: "js",
        artifactId: "js",
        artifactVersion: "1",
        maxDepth: 4,
        callSites: 1,
        maxCalls,
        maxDurationMs: 3000,
        jsSchemaVersion: 1,
        js: {
          format: "ludens.skill-js",
          schemaVersion: 1,
          code,
          ...(verify === undefined ? {} : { verify }),
          dependencies: { dep: target },
        },
        dependencyInputSchemas: { dep: objectSchema },
        outputSchema: objectSchema,
      },
    } as const;
  });
  return sealDescription({ ...body, nodes });
}

function fixture(
  description: FixedExecutionDescription,
  adapter = createFakeAdapter(),
) {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 1234 });
  const materialRef = deriveMaterialRef({
    sessionId: "s",
    idempotencyKey: "js",
  });
  const material = createExecutionMaterial({
    clock: () => 1000,
    materialRef,
    sessionId: "s",
    description,
    environment: environment(),
    binding: adapter.port.binding,
    origin: { sessionId: "s", turnId: "t", runId: "r", toolCallId: "c" },
  });
  const start = () =>
    runtime.start({
      executionId: "exec",
      materialRef,
      adapter: adapter.port,
      grantAuthority: allowAllGrants,
    });
  const run = async (
    status: "completed" | "failed" | "unknown" | "cancelled",
  ) => {
    await store.create(material);
    const reply = await start();
    assert.equal(reply.kind, "accepted", JSON.stringify(reply));
    await waitForStatus(runtime, "exec", status);
    return (await store.get(materialRef))!.report;
  };
  return { store, runtime, material, start, run };
}

const base = derivedFixedDescription();
const root = base.root.skillId;
for (const [label, verify, valid, reason] of [
  [
    "pure pass",
    "return {ok:output.value === 7 && !('progress' in api)}",
    true,
    "JS skill post-verification passed.",
  ],
  [
    "pure failure",
    "return {ok:false, reason:'missing observation'}",
    false,
    "missing observation",
  ],
  ["invalid shape", "return {ok:0}", false, "Invalid JS verification result"],
  ["exception", "throw Error('unavailable')", false, "Error: unavailable"],
] as const) {
  test(label, async () => {
    const { run } = fixture(withJs(base, root, "return {value:7}", verify));
    const report = await run(valid ? "completed" : "failed");
    assert.deepEqual(report.output, { value: 7 });
    assert.deepEqual(report.domainValidations, [
      {
        valid,
        summary: reason,
        evidence: [
          { ref: "js-verify:exec:root", kind: "skill_js_verify", observedAt: 1234 },
        ],
      },
    ]);
    if (!valid) {
      assert.equal(report.error?.code, "verify_failed");
      assert.equal(report.stopReason, "verify_failed");
    }
  });
}

for (const [label, readOnly, effects, allowed] of [
  ["explicit read-only", true, [], true],
  ["omitted classification", undefined, [], false],
  ["writable base", false, [], false],
  ["declared effects", true, [{ effectKey: "x", amount: 1 }], false],
] as const) {
  test(label, async () => {
    const delegate = createFakeAdapter();
    const adapter = createFakeAdapter({
      implementation: {
        ...delegate.implementation,
        declareEffects: () => effects,
        ...(readOnly === undefined ? {} : { readOnly }),
      },
    });
    const { run } = fixture(
      withJs(
        base,
        root,
        "return {}",
        "const r=await api.call('dep');return {ok:r.ok,reason:r.error?.code ?? 'observed'}",
      ),
      adapter,
    );
    const report = await run(allowed ? "completed" : "failed");
    assert.equal(
      report.domainValidations.at(-1)?.summary,
      allowed ? "observed" : "verify_write_denied",
    );
    assert.equal(delegate.invocations.length, allowed ? 1 : 0);
  });
}

for (const [label, status, effectsKnown, expected, code] of [
  ["cancellation", "cancelled", true, "cancelled", "cancelled"],
  [
    "unconfirmed operation",
    "unknown",
    false,
    "unknown",
    "effect_boundary_unknown",
  ],
  [
    "unconfirmed effects",
    "completed",
    false,
    "unknown",
    "effect_boundary_unknown",
  ],
] as const) {
  test(label, async () => {
    const adapter = createFakeAdapter({
      invoke: async (id) => ({
        ...completedResult(id.operationId),
        status,
        effectsKnown,
      }),
    });
    const { run } = fixture(
      withJs(
        base,
        root,
        "try {await api.call('dep')} catch {} return {swallowed:true}",
      ),
      adapter,
    );
    const report = await run(expected);
    assert.equal(report.error?.code, code);
    assert.equal(report.output, undefined);
  });
}

for (const [label, code, status, expected, calls] of [
  [
    "unknown alias",
    "const r=await api.call('missing'); return {code:r.error.code}",
    "completed",
    "dependency_missing",
    0,
  ],
  [
    "invalid argument",
    "const r=await api.call('dep',false); return {code:r.error.code}",
    "completed",
    "invalid_input",
    0,
  ],
  ["invalid output", "return 7", "failed", "invalid_output", 0],
  [
    "call budget",
    "try {await api.call('dep');await api.call('dep')} catch {} return {}",
    "failed",
    "budget_exceeded",
    1,
  ],
] as const) {
  test(label, async () => {
    const adapter = createFakeAdapter();
    const report = await fixture(
      withJs(base, root, code, undefined, 1),
      adapter,
    ).run(status);
    if (status === "completed")
      assert.deepEqual(report.output, { code: expected });
    else assert.equal(report.error?.code, expected);
    assert.equal(adapter.invocations.length, calls);
  });
}

const ir = (target: SkillRef) =>
  ({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: { type: "call", callId: "child", target, inputs: {} },
    outputs: {},
  }) as const;

const factualSummary =
  "interact returned without an observed change at (4,64,0) (hostile mob within 8m of bed)";
const genericMessage = "Operation effects remain unconfirmed";
const detailedMessage = `Operation effects remain unconfirmed: ${factualSummary}`;
for (const [label, nested, summary, errorMessage, expected] of [
  ["base summary", false, `  ${factualSummary}  `, "operation unknown", detailedMessage],
  ["blank summary", false, "  ", undefined, genericMessage],
  ["generic summary with detail in error", false, genericMessage, factualSummary, detailedMessage],
  ["nested summary", true, factualSummary, undefined, detailedMessage],
] as const) {
  test(`unknown effect boundary preserves the diagnostic (${label})`, async () => {
    const code = "await api.call('dep'); return {}";
    const description = nested
      ? withJs(
          nestedIrFixedDescription(ir(BASE_REF), ir(NESTED_CHILD_REF)),
          NESTED_CHILD_REF.skillId,
          code,
        )
      : base;
    const adapter = createFakeAdapter({
      invoke: async ({ operationId }) => ({
        ...completedResult(operationId),
        status: "unknown",
        summary,
        ...(errorMessage === undefined
          ? {}
          : { error: { code: "operation_unknown", message: errorMessage } }),
      }),
    });
    const report = await fixture(withJs(description, root, code), adapter)
      .run("unknown");
    assert.deepEqual(report.error, {
      code: "effect_boundary_unknown",
      message: expected,
    });
  });
}

for (const [label, rootJs, childJs, budget, expected] of [
  ["JS to IR", true, false, 3, "completed"],
  ["IR to JS", false, true, 3, "completed"],
  ["JS to JS", true, true, 3, "completed"],
  ["shared budget", true, true, 1, "failed"],
] as const) {
  test(label, async () => {
    let desc = nestedIrFixedDescription(ir(BASE_REF), ir(NESTED_CHILD_REF), {
      maxCalls: budget,
    });
    const code = "const r=await api.call('dep'); return {ok:r.ok}";
    if (rootJs) desc = withJs(desc, root, code);
    if (childJs) desc = withJs(desc, NESTED_CHILD_REF.skillId, code);
    const adapter = createFakeAdapter();
    const report = await fixture(desc, adapter).run(expected);
    assert.equal(adapter.invocations.length, expected === "completed" ? 1 : 0);
    if (expected === "failed")
      assert.equal(report.error?.code, "budget_exceeded");
    else assert.equal(report.budgetConsumed.calls, 2);
  });
}

for (const pending of ["none", "unconfirmed", "confirmed"] as const) {
  test(`orphaned JS reports its ledger and pending state (pending=${pending})`, async () => {
    let lookups = 0;
    const adapter = createFakeAdapter({
      getOperationStatus: async (id) => {
        lookups++;
        return pending === "confirmed"
          ? { status: "known", result: completedResult(id) }
          : { status: "unknown" };
      },
    });
    const { store, material, runtime, start } = fixture(
      withJs(base, root, "await api.call('dep');return {}", "return {ok:true}"),
      adapter,
    );
    const calls = ["1", "2"].map((path) => ({
      path,
      callId: path,
      ref: BASE_REF,
      kind: "base" as const,
      status: "completed" as const,
      summary: "observed",
      observedAt: 1,
      evidence: [],
      consumedEffects: [],
    }));
    await store.create({
      ...material,
      executionId: "exec",
      program: {
        ...material.program,
        phase: "running",
        calls: Object.fromEntries(calls.map((row) => [row.path, row])),
        ...(pending !== "none"
          ? {
              pendingOperation: {
                path: "3",
                operationId: "op3",
                ref: BASE_REF,
                status: "dispatching" as const,
                implementation: IMPLEMENTATION,
                preparedAt: 1,
              },
            }
          : {}),
      },
      report: {
        ...material.report,
        executionId: "exec",
        status: "running",
        calls,
      },
    });
    const summary =
      `JS skill ${root} (exec) was interrupted by runtime restart and was NOT replayed. Recorded calls before interruption: 2 (${BASE_REF.skillId}: completed; ${BASE_REF.skillId}: completed). ` +
      (pending !== "none"
        ? `Pending operation op3 (${BASE_REF.skillId}) remains unconfirmed by adapter. `
        : "No unconfirmed pending operation. ") +
      "Remaining JS code and post-verify did not finish; re-observe current state before deciding next step.";
    const orphan = await runtime.getStatus("exec");
    assert.equal(orphan?.summary, summary);
    assert.equal(orphan?.settled, true);
    assert.equal(orphan?.completeness, "unknown");
    assert.deepEqual(orphan?.error, {
      code: "js_interrupted_on_restart",
      message: summary,
    });
    const after =
      pending === "confirmed"
        ? `JS skill ${root} (exec) was interrupted by runtime restart and was NOT replayed. Recorded calls before interruption: 3 (${BASE_REF.skillId}: completed; ${BASE_REF.skillId}: completed; ${BASE_REF.skillId}: completed). No unconfirmed pending operation. Remaining JS code and post-verify did not finish; re-observe current state before deciding next step.`
        : summary;
    assert.deepEqual(await start(), {
      kind: "accepted",
      executionId: "exec",
      status: "unknown",
      summary: after,
      settled: true,
      error: {
        code: "js_interrupted_on_restart",
        message: after,
      },
    });
    const recovered = await runtime.getStatus("exec");
    assert.equal(recovered?.summary, after);
    assert.equal(recovered?.settled, true);
    assert.deepEqual(recovered?.error, {
      code: "js_interrupted_on_restart",
      message: after,
    });
    assert.equal(
      (await store.get(material.materialRef))?.report.stopReason,
      "js_interrupted_on_restart",
    );
    assert.equal(adapter.invocations.length, 0);
    assert.equal(lookups, pending === "none" ? 0 : 1);
  });
}

test("a nested IR dependency cannot dispatch from verify with a writable leaf", async () => {
  const description = nestedIrFixedDescription(
    ir(BASE_REF),
    ir(NESTED_CHILD_REF),
  );
  const adapter = createFakeAdapter();
  const report = await fixture(
    withJs(
      description,
      root,
      "return {}",
      "const r=await api.call('dep');return {ok:r.ok, reason:r.error.code}",
    ),
    adapter,
  ).run("failed");
  assert.equal(report.domainValidations.at(-1)?.summary, "verify_write_denied");
  assert.equal(report.calls.length, 0);
  assert.equal(adapter.invocations.length, 0);
});

for (const childJs of [true, false]) {
  test(`JS nesting shares depth across a ${childJs ? "JS" : "IR"} child`, async () => {
    let description = nestedIrFixedDescription(
      ir(BASE_REF),
      ir(NESTED_CHILD_REF),
      { maxDepth: 1 },
    );
    if (childJs)
      description = withJs(
        description,
        NESTED_CHILD_REF.skillId,
        "await api.call('dep');return {}",
      );
    const adapter = createFakeAdapter();
    const report = await fixture(
      withJs(
        description,
        root,
        "try { await api.call('dep') } catch {} return {}",
      ),
      adapter,
    ).run("failed");
    assert.equal(report.error?.code, "budget_exceeded");
    assert.equal(adapter.invocations.length, 0);
  });
}

test("worker output and bounded skill logs reach the execution report", async () => {
  const report = await fixture(
    withJs(
      base,
      root,
      "api.log('starting'); await api.sleep(5); const result=await api.call('dep');return {n:result.output.gathered}",
    ),
  ).run("completed");
  assert.deepEqual(report.output, { n: 1 });
  assert.deepEqual(report.jsLogs, ["starting"]);
});
test("a verify deadline preserves code output and a failed validation", async () => {
  const { fingerprint, ...body } = withJs(
    base,
    root,
    "return {answer:42}",
    "await api.sleep(3000);return {ok:true}",
  );
  const description = sealDescription({
    ...body,
    nodes: body.nodes.map((node) =>
      node.kind === "derived" && node.derived.kind === "js"
        ? { ...node, derived: { ...node.derived, maxDurationMs: 350 } }
        : node,
    ),
  });
  const report = await fixture(description).run("failed");
  assert.equal(report.error?.code, "verify_failed");
  assert.deepEqual(report.output, { answer: 42 });
  assert.equal(report.domainValidations.at(-1)?.valid, false);
});

test("normal Adapter rejection remains visible as a structured call result", async () => {
  const adapter = createFakeAdapter({
    invoke: async (request) => ({
      ...completedResult(request.operationId),
      status: "rejected",
      summary: "invalid target",
      error: { code: "invalid_target", message: "invalid target" },
    }),
  });
  const report = await fixture(
    withJs(
      base,
      root,
      "const r=await api.call('dep');return {status:r.status,reason:r.error.code}",
    ),
    adapter,
  ).run("completed");
  assert.deepEqual(report.output, {
    status: "rejected",
    reason: "invalid_target",
  });
});
test("input contract mismatch is returned before dispatch", async () => {
  const { fingerprint, ...body } = withJs(
    base,
    root,
    "const r=await api.call('dep',{name:4});return {code:r.error.code}",
  );
  const description = sealDescription({
    ...body,
    nodes: body.nodes.map((node) =>
      node.kind === "derived" && node.derived.kind === "js"
        ? {
            ...node,
            derived: {
              ...node.derived,
              dependencyInputSchemas: {
                dep: { type: "object", fields: { name: { type: "string" } } },
              } as const,
            },
          }
        : node,
    ),
  });
  const adapter = createFakeAdapter();
  const report = await fixture(description, adapter).run("completed");
  assert.deepEqual(report.output, { code: "invalid_input" });
  assert.equal(adapter.invocations.length, 0);
});

for (const [label, patch] of [
  ["artifact version", { jsSchemaVersion: 2 }],
  ["negative call limit", { maxCalls: -1 }],
  ["negative duration", { maxDurationMs: -1 }],
  ["invalid output schema", { outputSchema: { type: "invalid" } }],
  ["missing dependency schema", { dependencyInputSchemas: {} }],
] as const) {
  test(`JS admission rejects ${label}`, () => {
    const { fingerprint, ...body } = withJs(base, root, "return {}");
    const malformed = {
      ...body,
      nodes: body.nodes.map((node) =>
        node.kind === "derived"
          ? { ...node, derived: { ...node.derived, ...patch } }
          : node,
      ),
    };
    const description = sealDescription(
      malformed as unknown as Omit<FixedExecutionDescription, "fingerprint">,
    );
    assert.throws(() => fixture(description), { code: "invalid_description" });
  });
}

test("JS dependencies must match the pinned edges", () => {
  const { fingerprint, ...body } = withJs(base, root, "return {}");
  assert.throws(() => fixture(sealDescription({ ...body, edges: [] })), {
    code: "invalid_description",
  });
});

test("ordinary operation failure can be handled by JS without losing Adapter details", async () => {
  const adapter = createFakeAdapter({
    invoke: async (request) => ({
      ...completedResult(request.operationId, { detail: 3 }),
      status: "failed",
      summary: "observed failure",
      error: { code: "adapter_failure", message: "operation stopped" },
    }),
  });
  const report = await fixture(
    withJs(
      base,
      root,
      "const r=await api.call('dep');return {ok:r.ok,status:r.status,summary:r.summary,detail:r.output.detail}",
    ),
    adapter,
  ).run("completed");
  assert.deepEqual(report.output, {
    ok: false,
    status: "failed",
    summary: "observed failure",
    detail: 3,
  });
});
test("cancelling an in-flight JS call preserves an unconfirmed Adapter boundary", async () => {
  let started!: () => void;
  const invoked = new Promise<void>((resolve) => {
    started = resolve;
  });
  const adapter = createFakeAdapter({
    invoke: async (request) => {
      started();
      const { signal } = request;
      assert.ok(signal);
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
      return {
        ...completedResult(request.operationId),
        status: "cancelled",
        effectsKnown: false,
      };
    },
  });
  const { store, material, runtime, start } = fixture(
    withJs(base, root, "try {await api.call('dep')} catch {} return {}"),
    adapter,
  );
  await store.create(material);
  await start();
  await invoked;
  await runtime.cancel("exec", { requestId: "stop", reason: "requested" });
  const status = await waitForStatus(runtime, "exec", "unknown");
  assert.equal(status?.error?.code, "effect_boundary_unknown");
});

test("wall-clock timeout during an in-flight writable JS call settles as unknown instead of failed", async () => {
  const adapter = createFakeAdapter({
    invoke: async (request) => {
      await new Promise((resolve) =>
        request.signal?.addEventListener("abort", resolve, { once: true }),
      );
      return {
        ...completedResult(request.operationId),
        status: "cancelled",
        effectsKnown: false,
      };
    },
  });
  const desc = withJs(base, root, "await api.call('dep'); return {}");
  const { fingerprint: _fp, ...body } = desc;
  const timedDesc = sealDescription({
    ...body,
    nodes: body.nodes.map((node) =>
      node.kind === "derived" && node.derived.kind === "js"
        ? { ...node, derived: { ...node.derived, maxDurationMs: 120 } }
        : node,
    ),
  });
  const { store, material, runtime, start } = fixture(timedDesc, adapter);
  await store.create(material);
  await start();
  const status = await waitForStatus(runtime, "exec", "unknown");
  assert.equal(status?.error?.code, "effect_boundary_unknown");
});

test("nested JS child timeout forwards its abort signal to grandchild base operations", async () => {
  let grandchildAborted = false;
  const adapter = createFakeAdapter({
    invoke: async (request) => {
      await new Promise<void>((resolve) => {
        request.signal?.addEventListener(
          "abort",
          () => {
            grandchildAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return {
        ...completedResult(request.operationId),
        status: "cancelled",
        effectsKnown: true,
      };
    },
  });
  const nested = nestedIrFixedDescription(ir(BASE_REF), ir(NESTED_CHILD_REF));
  const withParent = withJs(
    nested,
    nested.root.skillId,
    "const r = await api.call('dep', {}); return { childOk: r.ok };",
  );
  const withChild = withJs(
    withParent,
    NESTED_CHILD_REF.skillId,
    "await api.call('dep', {}); return {};",
  );
  const { fingerprint: _fp, ...body } = withChild;
  const timedNested = sealDescription({
    ...body,
    nodes: body.nodes.map((node) =>
      node.ref.skillId === NESTED_CHILD_REF.skillId &&
      node.kind === "derived" &&
      node.derived.kind === "js"
        ? { ...node, derived: { ...node.derived, maxDurationMs: 120 } }
        : node,
    ),
  });
  const report = await fixture(timedNested, adapter).run("completed");
  assert.equal(grandchildAborted, true);
  assert.deepEqual(report.output, { childOk: false });
});

test("restart during an IR root executing a nested JS child settles as js_interrupted_on_restart without replay", async () => {
  let invokeCalls = 0;
  const adapter = createFakeAdapter({
    invoke: async (request) => {
      invokeCalls += 1;
      return completedResult(request.operationId);
    },
  });
  const irWithJsChild = withJs(
    nestedIrFixedDescription(ir(BASE_REF), ir(NESTED_CHILD_REF)),
    NESTED_CHILD_REF.skillId,
    "await api.call('dep', {}); return {};",
  );
  const { store, material, runtime, start } = fixture(irWithJsChild, adapter);
  await store.create({
    ...material,
    executionId: "exec",
    program: {
      ...material.program,
      phase: "running",
      programCounter: ["root/c1/code#1"],
      calls: {
        "root/c1/code#1": {
          path: "root/c1/code#1",
          callId: "code_1_dep",
          ref: BASE_REF,
          status: "completed",
          summary: "done",
          observedAt: 1000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        },
      },
    },
    report: {
      ...material.report,
      executionId: "exec",
      status: "running",
      calls: [
        {
          path: "root/c1/code#1",
          callId: "code_1_dep",
          ref: BASE_REF,
          kind: "base",
          status: "completed",
          summary: "done",
          evidence: [],
          consumedEffects: [],
        },
      ],
    },
  });
  const outcome = await start();
  assert.equal(outcome.kind, "accepted");
  if (outcome.kind === "accepted") {
    assert.equal(outcome.status, "unknown");
    assert.match(outcome.summary, /active nested JS skill/);
    assert.match(outcome.summary, /NOT replayed/);
  }
  assert.equal(invokeCalls, 0);
  const status = await runtime.getStatus("exec");
  assert.equal(status?.status, "unknown");
  assert.equal(status?.error?.code, "js_interrupted_on_restart");
});

test("JS budget_exceeded distinguishes per-skill maxCalls (code vs verify), depth, and session call limits (INC-050)", async (t) => {
  const { fingerprint: _fp, ...baseBody } = base;
  const sessionTightDesc = withJs(
    sealDescription({
      ...baseBody,
      budget: {
        request: { ...base.budget.request, maxCalls: 1 },
        granted: { ...base.budget.granted, maxCalls: 1 },
      },
    }),
    root,
    "await api.call('dep'); await api.call('dep'); return {}",
    undefined,
    2,
  );
  let depthTightDesc = nestedIrFixedDescription(
    ir(BASE_REF),
    ir(NESTED_CHILD_REF),
    { maxDepth: 1 },
  );
  depthTightDesc = withJs(
    depthTightDesc,
    NESTED_CHILD_REF.skillId,
    "await api.call('dep'); return {}",
  );
  depthTightDesc = withJs(
    depthTightDesc,
    root,
    "await api.call('dep'); return {}",
  );

  const cases = [
    {
      name: "session execution call budget exceeded reports phase and alias",
      description: sessionTightDesc,
      expectedPattern:
        /session execution call budget exceeded during code call to "dep"/,
      expectedInvocations: 1,
    },
    {
      name: "per-skill maxCalls exceeded during code reports phase, alias, and counts",
      description: withJs(
        base,
        root,
        "await api.call('dep'); await api.call('dep'); return {}",
        undefined,
        1,
      ),
      expectedPattern:
        /JS call budget exceeded during code call to "dep" \(call 2 > maxCalls=1; raise js\.limits\.maxCalls or reduce api\.call count across code and verify\)/,
      expectedInvocations: 1,
    },
    {
      name: "per-skill maxCalls exceeded during verify reports verify phase and counts",
      description: withJs(
        base,
        root,
        "await api.call('dep'); return {}",
        "await api.call('dep'); return { ok: true }",
        1,
      ),
      expectedPattern:
        /JS call budget exceeded during verify call to "dep" \(call 2 > maxCalls=1;/,
      expectedInvocations: 1,
    },
    {
      name: "depth budget exceeded reports depth and maxDepth",
      description: depthTightDesc,
      expectedPattern:
        /JS call depth budget exceeded during code call to "dep" \(depth 2 > maxDepth=1\)/,
      expectedInvocations: 0,
    },
  ] as const;

  for (const c of cases) {
    await t.test(c.name, async () => {
      const adapter = createFakeAdapter();
      const report = await fixture(c.description, adapter).run("failed");
      assert.equal(report.error?.code, "budget_exceeded");
      assert.match(report.error?.message ?? "", c.expectedPattern);
      assert.equal(adapter.invocations.length, c.expectedInvocations);
      assert.equal(report.completeness, "complete");
    });
  }
});

test("JS runtime sets completeness complete on clean deterministic failures and keeps cancelled/unknown incomplete (INC-052)", async (t) => {
  const cleanFailureCases = [
    {
      name: "budget_exceeded in verify after settled code calls",
      description: withJs(
        base,
        root,
        "await api.call('dep'); return {}",
        "await api.call('dep'); return { ok: true }",
        1,
      ),
      expectedCode: "budget_exceeded",
    },
    {
      name: "invalid_output with zero adapter calls",
      description: withJs(base, root, "return 42"),
      expectedCode: "invalid_output",
    },
    {
      name: "uncaught JS exception after settled adapter call",
      description: withJs(base, root, "await api.call('dep'); throw new Error('boom')"),
      expectedCode: "js_runtime_error",
    },
  ] as const;

  for (const c of cleanFailureCases) {
    await t.test(c.name, async () => {
      const report = await fixture(c.description, createFakeAdapter()).run("failed");
      assert.equal(report.status, "failed");
      assert.equal(report.error?.code, c.expectedCode);
      assert.equal(report.completeness, "complete");
    });
  }

  await t.test("unconfirmed adapter boundary keeps completeness unknown", async () => {
    const adapter = createFakeAdapter({
      invoke: async (id) => ({
        ...completedResult(id.operationId),
        status: "unknown",
        effectsKnown: false,
      }),
    });
    const report = await fixture(
      withJs(base, root, "await api.call('dep'); return {}"),
      adapter,
    ).run("unknown");
    assert.equal(report.status, "unknown");
    assert.equal(report.completeness, "unknown");
  });

  await t.test("cancelled JS execution keeps completeness incomplete", async () => {
    const adapter = createFakeAdapter();
    const { store, runtime, material, start } = fixture(
      withJs(base, root, "await api.call('dep'); await api.sleep(500); return {}"),
      adapter,
    );
    await store.create(material);
    const reply = await start();
    assert.equal(reply.kind, "accepted");
    while (adapter.invocations.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await runtime.cancel("exec", { requestId: "stop", reason: "requested" });
    await waitForStatus(runtime, "exec", "cancelled");
    const report = (await store.get(material.materialRef))!.report;
    assert.equal(report.status, "cancelled");
    assert.equal(report.completeness, "partial");
  });
});

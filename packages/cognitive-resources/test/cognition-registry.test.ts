import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DomainProviderError,
  type EvidenceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  createCognitiveRegistry,
  parseCognitiveBudget,
  type CognitiveContextContribution,
  type CognitiveEvaluationResult,
  type CognitiveEventResult,
  type CognitiveReflectionResult,
} from "@ludensagent/cognitive-resources/cognition";
import {
  CONTRIBUTION,
  EVALUATION_RESULT,
  FINDING,
  SCOPE,
  budget,
  createTestModule,
  evidence,
  expectInvalid,
} from "./cognition-test-helpers.ts";

function isCancelled(error: unknown): boolean {
  return (
    error instanceof DomainProviderError && error.code === "cancelled"
  );
}

function issueCodes(
  diagnostics: { readonly issues: readonly { readonly code: string }[] },
): readonly string[] {
  return diagnostics.issues.map((entry) => entry.code).sort();
}

test("cognitive budget parser rejects unknown fields and out-of-range values", () => {
  const valid = parseCognitiveBudget({
    maxDepth: 2,
    maxCandidates: 3,
    maxTasks: 4,
    maxAnalysisMs: 5,
  });
  assert.deepEqual(valid, {
    maxDepth: 2,
    maxCandidates: 3,
    maxTasks: 4,
    maxAnalysisMs: 5,
  });
  assert.ok(Object.isFrozen(valid));
  assert.deepEqual(
    parseCognitiveBudget({
      ...valid,
      maxResultBytes: 1024,
      maxDomainResults: 4,
    }),
    { ...valid, maxResultBytes: 1024, maxDomainResults: 4 },
  );

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    { id: "not an object", path: "budget", value: null },
    {
      id: "unknown field",
      path: "budget.extra",
      value: { ...valid, extra: 1 },
    },
    {
      id: "negative",
      path: "budget.maxDepth",
      value: { ...valid, maxDepth: -1 },
    },
    {
      id: "non-integer",
      path: "budget.maxCandidates",
      value: { ...valid, maxCandidates: 1.5 },
    },
    {
      id: "over ceiling",
      path: "budget.maxTasks",
      value: { ...valid, maxTasks: 4_097 },
    },
    {
      id: "result bytes over ceiling",
      path: "budget.maxResultBytes",
      value: { ...valid, maxResultBytes: 262_145 },
    },
    {
      id: "domain results over ceiling",
      path: "budget.maxDomainResults",
      value: { ...valid, maxDomainResults: 65 },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseCognitiveBudget(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("registry lifecycle runs registered to activated to evaluated and retained", async () => {
  let disposed = 0;
  const registry = createCognitiveRegistry({ scope: SCOPE });
  const module = createTestModule({
    dispose: async () => {
      disposed += 1;
    },
  });

  assert.deepEqual(registry.register(module), {
    id: "m1",
    version: "1.0.0",
    status: "registered",
  });
  expectInvalid(
    () => registry.register(module),
    "module.id",
    "duplicate module",
  );
  assert.equal(registry.status("missing"), undefined);

  assert.equal((await registry.initialize("m1")).status, "available");
  assert.equal((await registry.initialize("m1")).status, "available");
  assert.equal(registry.activate("m1").status, "activated");
  assert.equal(registry.activate("m1").status, "activated");

  await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(registry.status("m1")?.status, "evaluated");
  assert.equal(registry.retain("m1").status, "activated");
  assert.equal(registry.retain("m1").status, "activated");

  const contribution = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(contribution.diagnostics.completeness, "complete");
  assert.equal(contribution.summary, "summary");

  assert.equal((await registry.release("m1")).status, "released");
  assert.equal(disposed, 1);
  assert.equal((await registry.release("m1")).status, "released");
  assert.equal(disposed, 1);
  expectInvalid(
    () => registry.activate("m1"),
    "moduleId",
    "activate after release",
  );
  await assert.rejects(
    registry.initialize("missing"),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "not_found",
  );
});

test("failed initialization and registration are terminal until replacement", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      initialize: async () => {
        throw new Error("cannot initialize");
      },
    }),
  );
  await assert.rejects(registry.initialize("m1"), /cannot initialize/);
  assert.equal(registry.status("m1")?.status, "failed");
  expectInvalid(
    () => registry.activate("m1"),
    "moduleId",
    "activate failed module",
  );
  const result = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(result.diagnostics.completeness, "partial");
  assert.deepEqual(issueCodes(result.diagnostics), ["no_active_modules"]);
});

test("release and dispose call module dispose at most once", async () => {
  let calls = 0;
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      dispose: async () => {
        calls += 1;
        throw new Error("release failed");
      },
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  await assert.rejects(registry.release("m1"), /release failed/);
  assert.equal(registry.status("m1")?.status, "failed");
  await registry.dispose();
  assert.equal(calls, 1, "dispose must not run twice after release failed");

  let released = 0;
  const successful = createCognitiveRegistry({ scope: SCOPE });
  successful.register(
    createTestModule({
      dispose: async () => {
        released += 1;
      },
    }),
  );
  await successful.initialize("m1");
  successful.activate("m1");
  await successful.dispose();
  assert.equal(released, 1);
  assert.equal(successful.status("m1")?.status, "released");
});

test("registered modules release without calling dispose", async () => {
  let calls = 0;
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      dispose: async () => {
        calls += 1;
      },
    }),
  );
  assert.equal((await registry.release("m1")).status, "released");
  assert.equal(calls, 0);
  await registry.dispose();
  assert.equal(calls, 0);
});

test("only activated modules run; evaluated modules require retain", async () => {
  const calls: string[] = [];
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      id: "m1",
      contribution: async () => {
        calls.push("m1");
        return CONTRIBUTION;
      },
    }),
  );
  registry.register(
    createTestModule({
      id: "m2",
      contribution: async () => {
        calls.push("m2");
        return CONTRIBUTION;
      },
    }),
  );
  await registry.initialize("m1");
  await registry.initialize("m2");
  registry.activate("m1");

  const result = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.deepEqual(calls, ["m1"]);

  const selected = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
    moduleIds: ["m1"],
  });
  assert.equal(selected.modules[0]?.moduleId, "m1");
  assert.deepEqual(calls, ["m1", "m1"]);

  await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(registry.status("m1")?.status, "evaluated");
  const afterEvaluation = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(afterEvaluation.modules.length, 0);
  assert.deepEqual(issueCodes(afterEvaluation.diagnostics), [
    "no_active_modules",
  ]);
  assert.deepEqual(calls, ["m1", "m1"], "evaluated module must not run");

  registry.retain("m1");
  const afterRetain = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(afterRetain.modules[0]?.status, "ok");
  assert.deepEqual(calls, ["m1", "m1", "m1"]);

  const notActivated = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
    moduleIds: ["m2"],
  });
  assert.equal(notActivated.diagnostics.completeness, "partial");
  assert.deepEqual(issueCodes(notActivated.diagnostics), [
    "module_not_activated",
  ]);

  await assert.rejects(
    registry.contributeContext({
      context: { scope: SCOPE },
      topic: "status",
      moduleIds: ["missing"],
    }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "not_found",
  );
});

test("registry binds every trusted scope form and rejects a different scope", async () => {
  const scopes = [
    { type: "global" },
    { type: "agent", agentId: "a" },
    { type: "world", worldId: "w" },
    { type: "session", sessionId: "s" },
    { type: "project", projectId: "p" },
    { type: "adapter", adapterId: "ad" },
  ] as const;
  for (const scope of scopes) {
    const registry = createCognitiveRegistry({ scope });
    registry.register(createTestModule());
    await registry.initialize("m1");
    registry.activate("m1");
    const result = await registry.contributeContext({
      context: { scope },
      topic: "status",
    });
    assert.equal(result.diagnostics.completeness, "complete");
  }

  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(createTestModule());
  await registry.initialize("m1");
  registry.activate("m1");
  await assert.rejects(
    registry.contributeContext({
      context: { scope: { type: "project", projectId: "other" } },
      topic: "status",
    }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      String(error.details?.field).startsWith("context.scope"),
  );
});

test("module failures are isolated, invalid output is rejected, and diagnostics merge", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      id: "throws",
      contribution: async () => {
        throw new Error("boom");
      },
    }),
  );
  registry.register(
    createTestModule({
      id: "invalid",
      contribution: async () =>
        ({
          summary: "bad",
          findings: "not-an-array",
          references: [],
        }) as unknown as CognitiveContextContribution,
    }),
  );
  registry.register(
    createTestModule({
      id: "partial",
      contribution: async () => ({
        ...CONTRIBUTION,
        diagnostics: {
          completeness: "partial",
          failedProviderIds: ["memory:local"],
          notQueriedProviderIds: [],
          truncated: true,
          issues: [
            {
              providerId: "memory:local",
              code: "unavailable",
              retryable: true,
              message: "offline",
            },
          ],
        },
      }),
    }),
  );
  for (const id of ["throws", "invalid", "partial"]) {
    await registry.initialize(id);
    registry.activate(id);
  }

  const result = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(result.diagnostics.completeness, "partial");
  assert.equal(result.diagnostics.truncated, true);
  assert.deepEqual(result.diagnostics.failedProviderIds, [
    "throws",
    "invalid",
    "memory:local",
  ]);
  assert.deepEqual(issueCodes(result.diagnostics), [
    "invalid_module_result",
    "module_error",
    "unavailable",
  ]);
  assert.equal(result.findings.length, 1);
  assert.equal(result.summary, "summary");
});

test("deadline aborts the module signal and discards late results", async () => {
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 5 }),
  });
  let moduleSignal: AbortSignal | undefined;
  let resolvedLate = false;
  registry.register(
    createTestModule({
      contribution: async (request) => {
        moduleSignal = request.context.signal;
        await new Promise<void>((resolve) => {
          request.context.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        resolvedLate = true;
        return { ...CONTRIBUTION, summary: "late" };
      },
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  const caller = new AbortController();
  const result = await registry.contributeContext({
    context: { scope: SCOPE, signal: caller.signal },
    topic: "status",
  });
  assert.equal(moduleSignal?.aborted, true);
  // The per-call controller is distinct and never aborts the caller signal.
  assert.notEqual(moduleSignal, caller.signal);
  assert.equal(caller.signal.aborted, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(resolvedLate, true);
  // The module may finish despite cooperative cancellation, but its late
  // result must never be accepted into the call result.
  assert.notEqual(result.summary, "late");
  assert.equal(result.modules[0]?.status, "failed");
  assert.deepEqual(issueCodes(result.diagnostics), ["budget_exhausted"]);
});

test("concurrent module calls use distinct deadline controllers", async () => {
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 5 }),
  });
  const signals: AbortSignal[] = [];
  registry.register(
    createTestModule({
      contribution: async (request) => {
        const signal = request.context.signal!;
        signals.push(signal);
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return CONTRIBUTION;
      },
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  const [first, second] = await Promise.all([
    registry.contributeContext({ context: { scope: SCOPE }, topic: "one" }),
    registry.contributeContext({ context: { scope: SCOPE }, topic: "two" }),
  ]);
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(first.diagnostics.truncated, true);
  assert.equal(second.diagnostics.truncated, true);
});

test("contribution enforces time, candidate, reference and cancellation budgets", async () => {
  const timed = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 10 }),
  });
  timed.register(
    createTestModule({
      contribution: () => new Promise<CognitiveContextContribution>(() => {}),
    }),
  );
  await timed.initialize("m1");
  timed.activate("m1");
  const started = Date.now();
  const timedResult = await timed.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.ok(Date.now() - started < 2_000, "budget must stop waiting");
  assert.equal(timedResult.diagnostics.truncated, true);
  assert.equal(timedResult.diagnostics.completeness, "partial");
  assert.equal(timedResult.modules[0]?.status, "failed");
  assert.deepEqual(issueCodes(timedResult.diagnostics), ["budget_exhausted"]);

  const zero = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 0 }),
  });
  zero.register(createTestModule());
  await zero.initialize("m1");
  zero.activate("m1");
  const zeroResult = await zero.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(zeroResult.diagnostics.truncated, true);
  assert.equal(zeroResult.modules[0]?.issue?.code, "budget_exhausted");

  const capped = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxCandidates: 0 }),
  });
  capped.register(
    createTestModule({
      contribution: async () => ({
        ...CONTRIBUTION,
        followUp: undefined,
      }),
    }),
  );
  await capped.initialize("m1");
  capped.activate("m1");
  const cappedResult = await capped.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(cappedResult.findings.length, 0);
  assert.equal(cappedResult.diagnostics.truncated, true);

  const controller = new AbortController();
  controller.abort();
  let called = false;
  const cancelled = createCognitiveRegistry({ scope: SCOPE });
  cancelled.register(
    createTestModule({
      contribution: async () => {
        called = true;
        return CONTRIBUTION;
      },
    }),
  );
  await cancelled.initialize("m1");
  cancelled.activate("m1");
  await assert.rejects(
    cancelled.contributeContext({
      context: { scope: SCOPE, signal: controller.signal },
      topic: "status",
    }),
    isCancelled,
  );
  assert.equal(called, false);
});

test("contribution caps aggregate references", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  for (let index = 0; index < 5; index += 1) {
    registry.register(
      createTestModule({
        id: `m${index}`,
        contribution: async () => ({
          summary: `m${index}`,
          findings: [],
          references: Array.from({ length: 60 }, (_, position) =>
            evidence(`e-${index}-${position}`),
          ),
        }),
      }),
    );
    await registry.initialize(`m${index}`);
    registry.activate(`m${index}`);
  }
  const result = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(result.references.length, 256);
  assert.equal(result.diagnostics.truncated, true);
});

test("evaluation aggregates statuses, confidence and diagnostics", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      id: "a",
      evaluation: async () => EVALUATION_RESULT,
    }),
  );
  registry.register(
    createTestModule({
      id: "b",
      evaluation: async () => ({
        ...EVALUATION_RESULT,
        status: "partial",
        confidence: { kind: "qualitative", level: "low" },
      }),
    }),
  );
  for (const id of ["a", "b"]) {
    await registry.initialize(id);
    registry.activate(id);
  }
  const mixed = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(mixed.status, "partial");
  assert.equal(mixed.confidence.kind, "unknown");
  assert.equal(registry.status("a")?.status, "evaluated");

  const unknown = createCognitiveRegistry({ scope: SCOPE });
  unknown.register(createTestModule());
  const unknownResult = await unknown.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(unknownResult.status, "unknown");
  assert.equal(unknownResult.diagnostics.completeness, "partial");
  assert.deepEqual(issueCodes(unknownResult.diagnostics), [
    "no_active_modules",
  ]);
});

test("evaluation isolates failures, invalid results and cancellations", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      id: "throws",
      evaluation: async () => {
        throw new Error("evaluation failed");
      },
    }),
  );
  registry.register(
    createTestModule({
      id: "invalid",
      evaluation: async () => ({ status: "done" }) as never,
    }),
  );
  for (const id of ["throws", "invalid"]) {
    await registry.initialize(id);
    registry.activate(id);
  }
  const result = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(issueCodes(result.diagnostics), [
    "invalid_module_result",
    "module_error",
  ]);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    registry.evaluate({
      context: { scope: SCOPE, signal: controller.signal },
      subject: { kind: "project", projectId: "project-1" },
    }),
    isCancelled,
  );

  const cancelling = createCognitiveRegistry({ scope: SCOPE });
  cancelling.register(
    createTestModule({
      evaluation: async () => {
        throw new DomainProviderError("cancelled", "module cancelled");
      },
    }),
  );
  await cancelling.initialize("m1");
  cancelling.activate("m1");
  await assert.rejects(
    cancelling.evaluate({
      context: { scope: SCOPE },
      subject: { kind: "project", projectId: "project-1" },
    }),
    isCancelled,
  );
});

test("evaluation enforces zero, timed-out and truncated budgets", async () => {
  const zero = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 0 }),
  });
  zero.register(createTestModule());
  await zero.initialize("m1");
  zero.activate("m1");
  const zeroResult = await zero.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(zeroResult.status, "budget-truncated");
  assert.equal(zeroResult.diagnostics.truncated, true);

  const timed = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 5 }),
  });
  timed.register(
    createTestModule({
      evaluation: () => new Promise<CognitiveEvaluationResult>(() => {}),
    }),
  );
  await timed.initialize("m1");
  timed.activate("m1");
  const timedResult = await timed.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(timedResult.status, "budget-truncated");

  const truncated = createCognitiveRegistry({ scope: SCOPE });
  truncated.register(
    createTestModule({
      evaluation: async () => ({
        ...EVALUATION_RESULT,
        diagnostics: {
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: true,
          issues: [],
        },
      }),
    }),
  );
  await truncated.initialize("m1");
  truncated.activate("m1");
  const truncatedResult = await truncated.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(truncatedResult.status, "partial");
  assert.equal(truncatedResult.diagnostics.truncated, true);
});

test("event handling covers accepted, void, invalid, budget and cancellation", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      id: "void",
      event: async () => {},
    }),
  );
  registry.register(
    createTestModule({
      id: "details",
      event: async () => ({
        accepted: true,
        summary: "handled",
        findings: [FINDING],
        references: [evidence("e9")],
        followUp: [{ id: "q1", purpose: "read" }],
      }),
    }),
  );
  registry.register(
    createTestModule({
      id: "invalid",
      event: async () => ({ accepted: "yes" }) as never,
    }),
  );
  for (const id of ["void", "details", "invalid"]) {
    await registry.initialize(id);
    registry.activate(id);
  }
  const result = await registry.handleEvent({
    id: "e1",
    type: "t",
    occurredAt: 1,
    context: { scope: SCOPE },
  });
  assert.equal(result.accepted, true);
  assert.equal(result.summary, "handled");
  assert.equal(result.findings.length, 1);
  assert.equal(result.references.length, 1);
  assert.equal(result.followUp.length, 1);
  assert.equal(result.modules.length, 3);
  assert.deepEqual(issueCodes(result.diagnostics), ["invalid_module_result"]);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    registry.handleEvent({
      id: "e2",
      type: "t",
      occurredAt: 1,
      context: { scope: SCOPE, signal: controller.signal },
    }),
    isCancelled,
  );

  const zero = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 0 }),
  });
  zero.register(
    createTestModule({ event: async () => ({ accepted: true }) }),
  );
  await zero.initialize("m1");
  zero.activate("m1");
  const zeroResult = await zero.handleEvent({
    id: "e3",
    type: "t",
    occurredAt: 1,
    context: { scope: SCOPE },
  });
  assert.equal(zeroResult.accepted, false);
  assert.equal(zeroResult.diagnostics.truncated, true);
});

test("event handling covers timeouts, module errors and no handlers", async () => {
  const timed = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 5 }),
  });
  timed.register(
    createTestModule({
      event: () => new Promise<CognitiveEventResult>(() => {}),
    }),
  );
  await timed.initialize("m1");
  timed.activate("m1");
  const timedResult = await timed.handleEvent({
    id: "e1",
    type: "t",
    occurredAt: 1,
    context: { scope: SCOPE },
  });
  assert.deepEqual(issueCodes(timedResult.diagnostics), [
    "budget_exhausted",
  ]);

  const failing = createCognitiveRegistry({ scope: SCOPE });
  failing.register(
    createTestModule({
      event: async () => {
        throw new Error("event failed");
      },
    }),
  );
  await failing.initialize("m1");
  failing.activate("m1");
  const failingResult = await failing.handleEvent({
    id: "e2",
    type: "t",
    occurredAt: 1,
    context: { scope: SCOPE },
  });
  assert.deepEqual(issueCodes(failingResult.diagnostics), ["module_error"]);

  const none = createCognitiveRegistry({ scope: SCOPE });
  none.register(createTestModule());
  await none.initialize("m1");
  none.activate("m1");
  const noneResult = await none.handleEvent({
    id: "e3",
    type: "t",
    occurredAt: 1,
    context: { scope: SCOPE },
  });
  assert.equal(noneResult.accepted, false);
  assert.equal(noneResult.modules.length, 0);
  assert.equal(noneResult.diagnostics.completeness, "partial");
  assert.equal(
    noneResult.diagnostics.issues.some(
      (issue) => issue.code === "no_active_modules",
    ),
    true,
  );
});

test("reflection covers missing modules, details, budgets, timeouts and errors", async () => {
  const empty = createCognitiveRegistry({ scope: SCOPE });
  const emptyResult = await empty.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.equal(emptyResult.diagnostics.completeness, "partial");
  assert.deepEqual(issueCodes(emptyResult.diagnostics), [
    "no_active_modules",
  ]);

  const details = createCognitiveRegistry({ scope: SCOPE });
  details.register(
    createTestModule({
      reflect: async () => ({
        summary: "lesson",
        findings: [FINDING],
        references: [evidence("r1")],
        followUp: [{ id: "q1", purpose: "read" }],
      }),
    }),
  );
  await details.initialize("m1");
  details.activate("m1");
  const detailsResult = await details.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.equal(detailsResult.summary, "lesson");
  assert.equal(detailsResult.findings.length, 1);
  assert.equal(detailsResult.followUp.length, 1);

  const zero = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 0 }),
  });
  zero.register(
    createTestModule({
      reflect: async () => ({
        summary: "x",
        findings: [],
        references: [],
      }),
    }),
  );
  await zero.initialize("m1");
  zero.activate("m1");
  const zeroResult = await zero.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.equal(zeroResult.diagnostics.truncated, true);
  assert.equal(zeroResult.modules[0]?.issue?.code, "budget_exhausted");

  const invalid = createCognitiveRegistry({ scope: SCOPE });
  invalid.register(
    createTestModule({
      reflect: async () => ({ summary: "x" }) as never,
    }),
  );
  await invalid.initialize("m1");
  invalid.activate("m1");
  const invalidResult = await invalid.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.deepEqual(issueCodes(invalidResult.diagnostics), [
    "invalid_module_result",
  ]);

  const failing = createCognitiveRegistry({ scope: SCOPE });
  failing.register(
    createTestModule({
      reflect: async () => {
        throw new Error("reflection failed");
      },
    }),
  );
  await failing.initialize("m1");
  failing.activate("m1");
  const failingResult = await failing.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.deepEqual(issueCodes(failingResult.diagnostics), ["module_error"]);

  const timed = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 5 }),
  });
  timed.register(
    createTestModule({
      reflect: () => new Promise<CognitiveReflectionResult>(() => {}),
    }),
  );
  await timed.initialize("m1");
  timed.activate("m1");
  const timedResult = await timed.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.equal(timedResult.diagnostics.truncated, true);
});

test("reflection caps aggregate references", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  for (let index = 0; index < 5; index += 1) {
    registry.register(
      createTestModule({
        id: `m${index}`,
        reflect: async () => ({
          summary: `m${index}`,
          findings: [],
          references: Array.from({ length: 60 }, (_, position) =>
            evidence(`r-${index}-${position}`),
          ),
        }),
      }),
    );
    await registry.initialize(`m${index}`);
    registry.activate(`m${index}`);
  }
  const result = await registry.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.equal(result.references.length, 256);
  assert.equal(result.diagnostics.truncated, true);
});

test("registry clamps request budgets to the trusted ceiling", async () => {
  let observed: number | undefined;
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 100 }),
  });
  registry.register(
    createTestModule({
      contribution: async (request) => {
        observed = request.budget?.maxAnalysisMs;
        return CONTRIBUTION;
      },
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
    budget: budget({ maxAnalysisMs: 600_000 }),
  });
  assert.equal(observed, 100);
});

test("registry detects an exhausted deadline before invoking a module", async () => {
  let tick = 0;
  const values = [0, 0, 1];
  const clock = () => values[Math.min(tick++, values.length - 1)]!;
  let called = false;
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxAnalysisMs: 1 }),
    clock,
  });
  registry.register(
    createTestModule({
      contribution: async () => {
        called = true;
        return CONTRIBUTION;
      },
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  const result = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.equal(called, false);
  assert.equal(result.diagnostics.truncated, true);
});

test("registry propagates an abort raised during the budget check", async () => {
  const controller = new AbortController();
  let tick = 0;
  const clock = () => {
    tick += 1;
    if (tick === 2) {
      controller.abort();
    }
    return 0;
  };
  const registry = createCognitiveRegistry({ scope: SCOPE, clock });
  registry.register(createTestModule());
  await registry.initialize("m1");
  registry.activate("m1");
  await assert.rejects(
    registry.contributeContext({
      context: { scope: SCOPE, signal: controller.signal },
      topic: "status",
    }),
    isCancelled,
  );
});

test("registry lists module states", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(createTestModule({ id: "a" }));
  registry.register(createTestModule({ id: "b" }));
  await registry.initialize("a");
  registry.activate("a");
  assert.deepEqual(
    registry.list().map((entry) => [entry.id, entry.status]),
    [
      ["a", "activated"],
      ["b", "registered"],
    ],
  );
});

test("contribution stops after a follow-up budget truncation", async () => {
  const calls: string[] = [];
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxCandidates: 1 }),
  });
  for (const id of ["first", "second"]) {
    registry.register(
      createTestModule({
        id,
        contribution: async () => {
          calls.push(id);
          return {
            summary: id,
            findings: [],
            references: [],
            followUp: [
              { id: `${id}-1`, purpose: "one" },
              { id: `${id}-2`, purpose: "two" },
            ],
          };
        },
      }),
    );
    await registry.initialize(id);
    registry.activate(id);
  }
  const result = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.deepEqual(calls, ["first"]);
  assert.equal(result.followUp.length, 1);
  assert.equal(result.diagnostics.truncated, true);
});

async function moduleWithFindings(
  registry: ReturnType<typeof createCognitiveRegistry>,
  id: string,
  onCall: () => void,
  kind: "contribution" | "evaluation" | "event" | "reflect",
): Promise<void> {
  const found = { ...FINDING, id: id + "-finding" };
  if (kind === "contribution") {
    registry.register(
      createTestModule({
        id,
        contribution: async () => {
          onCall();
          return { summary: id, findings: [found], references: [] };
        },
      }),
    );
  } else if (kind === "evaluation") {
    registry.register(
      createTestModule({
        id,
        evaluation: async () => {
          onCall();
          return { ...EVALUATION_RESULT, findings: [found] };
        },
      }),
    );
  } else if (kind === "event") {
    registry.register(
      createTestModule({
        id,
        event: async () => {
          onCall();
          return { accepted: true, findings: [found] };
        },
      }),
    );
  } else {
    registry.register(
      createTestModule({
        id,
        reflect: async () => {
          onCall();
          return { summary: id, findings: [found], references: [] };
        },
      }),
    );
  }
  await registry.initialize(id);
  registry.activate(id);
}

test("all aggregation paths stop after a candidate budget truncation", async () => {
  for (const kind of [
    "contribution",
    "evaluation",
    "event",
    "reflect",
  ] as const) {
    const calls: string[] = [];
    const registry = createCognitiveRegistry({
      scope: SCOPE,
      budget: budget({ maxCandidates: 0 }),
    });
    await moduleWithFindings(registry, "first", () => calls.push("first"), kind);
    await moduleWithFindings(registry, "second", () => calls.push("second"), kind);
    if (kind === "contribution") {
      await registry.contributeContext({
        context: { scope: SCOPE },
        topic: "status",
      });
    } else if (kind === "evaluation") {
      await registry.evaluate({
        context: { scope: SCOPE },
        subject: { kind: "project", projectId: "project-1" },
      });
    } else if (kind === "event") {
      await registry.handleEvent({
        id: "e1",
        type: "t",
        occurredAt: 1,
        context: { scope: SCOPE },
      });
    } else {
      await registry.reflect({
        context: { scope: SCOPE },
        topic: "reflect",
      });
    }
    assert.deepEqual(calls, ["first"], kind + " must stop after truncation");
  }
});

test("diagnostics merge not-queried providers and in-flight cancellation", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      contribution: async () => ({
        ...CONTRIBUTION,
        diagnostics: {
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: ["knowledge:offline"],
          truncated: false,
          issues: [],
        },
      }),
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  const result = await registry.contributeContext({
    context: { scope: SCOPE },
    topic: "status",
  });
  assert.deepEqual(result.diagnostics.notQueriedProviderIds, [
    "knowledge:offline",
  ]);
  assert.equal(result.diagnostics.completeness, "partial");

  const controller = new AbortController();
  const pending = createCognitiveRegistry({ scope: SCOPE });
  pending.register(
    createTestModule({
      contribution: () => new Promise<CognitiveContextContribution>(() => {}),
    }),
  );
  await pending.initialize("m1");
  pending.activate("m1");
  const promise = pending.contributeContext({
    context: { scope: SCOPE, signal: controller.signal },
    topic: "status",
  });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(promise, isCancelled);
});

test("lifecycle rejects retain and initialize from the wrong states", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(createTestModule());
  expectInvalid(
    () => registry.retain("m1"),
    "moduleId",
    "retain registered",
  );
  await registry.initialize("m1");
  expectInvalid(
    () => registry.retain("m1"),
    "moduleId",
    "retain available",
  );
  registry.activate("m1");
  await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal((await registry.initialize("m1")).status, "evaluated");
  expectInvalid(
    () => registry.activate("m1"),
    "moduleId",
    "activate evaluated module",
  );
  await registry.release("m1");
  await assert.rejects(
    registry.initialize("m1"),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
});

test("registry dispose covers registered and failing modules", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  let disposed = 0;
  registry.register(
    createTestModule({
      id: "registered",
      dispose: async () => {
        disposed += 1;
      },
    }),
  );
  registry.register(
    createTestModule({
      id: "failing",
      dispose: async () => {
        throw new Error("dispose failed");
      },
    }),
  );
  await registry.initialize("failing");
  registry.activate("failing");
  await assert.rejects(registry.dispose(), /dispose failed/);
  assert.equal(registry.status("registered")?.status, "released");
  assert.equal(registry.status("failing")?.status, "failed");
  assert.equal(disposed, 0);
});

test("evaluation handles unknown confidence and caps references", async () => {
  const unknown = createCognitiveRegistry({ scope: SCOPE });
  unknown.register(
    createTestModule({
      evaluation: async () => ({
        ...EVALUATION_RESULT,
        confidence: { kind: "unknown" },
      }),
    }),
  );
  await unknown.initialize("m1");
  unknown.activate("m1");
  const unknownResult = await unknown.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(unknownResult.confidence.kind, "unknown");

  const capped = createCognitiveRegistry({ scope: SCOPE });
  for (let index = 0; index < 5; index += 1) {
    capped.register(
      createTestModule({
        id: `m${index}`,
        evaluation: async () => ({
          ...EVALUATION_RESULT,
          references: Array.from({ length: 60 }, (_, position) =>
            evidence(`e-${index}-${position}`),
          ),
        }),
      }),
    );
    await capped.initialize(`m${index}`);
    capped.activate(`m${index}`);
  }
  const cappedResult = await capped.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(cappedResult.references.length, 256);
  assert.equal(cappedResult.diagnostics.truncated, true);
  assert.equal(cappedResult.status, "partial");
});

test("event result follow-ups stop after a budget truncation", async () => {
  const calls: string[] = [];
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxCandidates: 1 }),
  });
  for (const id of ["first", "second"]) {
    registry.register(
      createTestModule({
        id,
        event: async () => {
          calls.push(id);
          return {
            accepted: true,
            followUp: [
              { id: `${id}-1`, purpose: "one" },
              { id: `${id}-2`, purpose: "two" },
            ],
          };
        },
      }),
    );
    await registry.initialize(id);
    registry.activate(id);
  }
  const result = await registry.handleEvent({
    id: "e1",
    type: "t",
    occurredAt: 1,
    context: { scope: SCOPE },
  });
  assert.deepEqual(calls, ["first"]);
  assert.equal(result.followUp.length, 1);
  assert.equal(result.diagnostics.truncated, true);
});

test("reflection follow-ups stop after a budget truncation", async () => {
  const calls: string[] = [];
  const registry = createCognitiveRegistry({
    scope: SCOPE,
    budget: budget({ maxCandidates: 1 }),
  });
  for (const id of ["first", "second"]) {
    registry.register(
      createTestModule({
        id,
        reflect: async () => {
          calls.push(id);
          return {
            summary: id,
            findings: [],
            references: [],
            followUp: [
              { id: `${id}-1`, purpose: "one" },
              { id: `${id}-2`, purpose: "two" },
            ],
          };
        },
      }),
    );
    await registry.initialize(id);
    registry.activate(id);
  }
  const result = await registry.reflect({
    context: { scope: SCOPE },
    topic: "reflect",
  });
  assert.deepEqual(calls, ["first"]);
  assert.equal(result.followUp.length, 1);
  assert.equal(result.diagnostics.truncated, true);
});

test("release after a failed dispose does not call dispose again", async () => {
  let calls = 0;
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      dispose: async () => {
        calls += 1;
        throw new Error("release failed");
      },
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  await assert.rejects(registry.release("m1"), /release failed/);
  const second = await registry.release("m1");
  assert.equal(second.status, "failed");
  assert.equal(calls, 1);
});

test("event handling caps aggregate references", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  for (let index = 0; index < 5; index += 1) {
    registry.register(
      createTestModule({
        id: `m${index}`,
        event: async () => ({
          accepted: true,
          references: Array.from({ length: 60 }, (_, position) =>
            evidence(`e-${index}-${position}`),
          ),
        }),
      }),
    );
    await registry.initialize(`m${index}`);
    registry.activate(`m${index}`);
  }
  const result = await registry.handleEvent({
    id: "e1",
    type: "t",
    occurredAt: 1,
    context: { scope: SCOPE },
  });
  assert.equal(result.references.length, 256);
  assert.equal(result.diagnostics.truncated, true);
});

test("reflection rejects a pre-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(
    createTestModule({
      reflect: async () => ({
        summary: "x",
        findings: [],
        references: [],
      }),
    }),
  );
  await registry.initialize("m1");
  registry.activate("m1");
  await assert.rejects(
    registry.reflect({
      context: { scope: SCOPE, signal: controller.signal },
      topic: "reflect",
    }),
    isCancelled,
  );
});

test("evaluation respects explicit module selection", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE });
  registry.register(createTestModule({ id: "a" }));
  registry.register(createTestModule({ id: "b" }));
  for (const id of ["a", "b"]) {
    await registry.initialize(id);
    registry.activate(id);
  }
  const result = await registry.evaluate({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "project-1" },
    moduleIds: ["a"],
  });
  assert.equal(result.modules.length, 1);
  assert.equal(result.modules[0]?.moduleId, "a");
  assert.equal(registry.status("a")?.status, "evaluated");
  assert.equal(registry.status("b")?.status, "activated");
});

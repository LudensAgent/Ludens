import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseCognitiveCallContext,
  parseCognitiveContextRequest,
  parseCognitiveEvaluationRequest,
  parseCognitiveEvent,
  parseCognitiveModuleDescriptor,
  parseCognitiveReflectionRequest,
  type CognitiveEvent,
  type CognitiveEventResult,
  type CognitiveReflectionResult,
} from "@ludensagent/cognitive-resources/cognition";
import {
  parseCognitiveContextContribution,
  parseCognitiveEvaluationResult,
  parseCognitiveEventResult,
  parseCognitiveFinding,
  parseCognitiveFollowUpRequest,
  parseCognitiveReflectionResult,
  parseCognitiveStateSummary,
} from "@ludensagent/cognitive-resources/cognition/contracts/validation";
import {
  CONTRIBUTION,
  EVALUATION_RESULT,
  FINDING,
  SCOPE,
  budget,
  evidence,
  expectInvalid,
} from "./cognition-test-helpers.ts";

test("module descriptor parser validates identity, version and purposes", () => {
  const valid = parseCognitiveModuleDescriptor({
    id: "m1",
    version: "1.0.0",
    purposes: ["project", "planning"],
  });
  assert.deepEqual(valid, {
    id: "m1",
    version: "1.0.0",
    purposes: ["project", "planning"],
  });
  assert.ok(Object.isFrozen(valid));

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    { id: "null", path: "module", value: null },
    { id: "unknown", path: "module.extra", value: { ...valid, extra: 1 } },
    { id: "empty id", path: "module.id", value: { ...valid, id: "" } },
    {
      id: "long id",
      path: "module.id",
      value: { ...valid, id: "x".repeat(201) },
    },
    {
      id: "empty version",
      path: "module.version",
      value: { ...valid, version: "" },
    },
    {
      id: "long version",
      path: "module.version",
      value: { ...valid, version: "x".repeat(101) },
    },
    {
      id: "purposes not array",
      path: "module.purposes",
      value: { ...valid, purposes: "project" },
    },
    {
      id: "duplicate purpose",
      path: "module.purposes[1]",
      value: { ...valid, purposes: ["a", "a"] },
    },
    {
      id: "long purpose",
      path: "module.purposes[0]",
      value: { ...valid, purposes: ["x".repeat(201)] },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseCognitiveModuleDescriptor(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("call context parser validates scope, actor and signal", () => {
  const controller = new AbortController();
  const valid = parseCognitiveCallContext({
    scope: SCOPE,
    actorId: "agent-1",
    signal: controller.signal,
  });
  assert.equal(valid.actorId, "agent-1");
  assert.equal(valid.signal, controller.signal);

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    { id: "null", path: "context", value: null },
    { id: "unknown", path: "context.extra", value: { scope: SCOPE, extra: 1 } },
    { id: "missing scope", path: "context.scope", value: { actorId: "a" } },
    {
      id: "empty actor",
      path: "context.actorId",
      value: { scope: SCOPE, actorId: "" },
    },
    {
      id: "long actor",
      path: "context.actorId",
      value: { scope: SCOPE, actorId: "x".repeat(201) },
    },
    {
      id: "bad signal",
      path: "context.signal",
      value: { scope: SCOPE, signal: {} },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseCognitiveCallContext(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("finding, state and follow-up parsers validate bounds", () => {
  assert.deepEqual(parseCognitiveFinding(FINDING), FINDING);
  const findingCases: readonly {
    id: string;
    path: string;
    value: unknown;
  }[] = [
    { id: "not object", path: "finding", value: null },
    { id: "unknown", path: "finding.extra", value: { ...FINDING, extra: 1 } },
    { id: "empty id", path: "finding.id", value: { ...FINDING, id: "" } },
    {
      id: "long summary",
      path: "finding.summary",
      value: { ...FINDING, summary: "x".repeat(2_001) },
    },
    {
      id: "invalid reference",
      path: "finding.references[0].id",
      value: { ...FINDING, references: [{}] },
    },
    {
      id: "invalid confidence",
      path: "finding.confidence.kind",
      value: { ...FINDING, confidence: { kind: "maybe" } },
    },
    {
      id: "invalid freshness",
      path: "finding.freshness.status",
      value: { ...FINDING, freshness: { status: "whenever" } },
    },
    {
      id: "too many references",
      path: "finding.references",
      value: {
        ...FINDING,
        references: Array.from({ length: 65 }, (_, index) =>
          evidence(`e${index}`),
        ),
      },
    },
  ];
  for (const entry of findingCases) {
    expectInvalid(
      () => parseCognitiveFinding(entry.value),
      entry.path,
      entry.id,
    );
  }

  assert.deepEqual(parseCognitiveStateSummary({ headline: "state" }), {
    headline: "state",
  });
  expectInvalid(
    () => parseCognitiveStateSummary({ headline: "" }),
    "state.headline",
    "empty headline",
  );
  expectInvalid(
    () => parseCognitiveStateSummary({ headline: "x", blueprintId: "b" }),
    "state.blueprintId",
    "blueprint id is not part of S1 state",
  );

  const followUp = parseCognitiveFollowUpRequest({
    id: "q1",
    purpose: "read",
    resource: { providerId: "p", resourceType: "project", resourceId: "r" },
  });
  assert.equal(followUp.id, "q1");
  expectInvalid(
    () => parseCognitiveFollowUpRequest({ id: "q1", purpose: "" }),
    "followUp.purpose",
    "empty follow-up purpose",
  );
  expectInvalid(
    () =>
      parseCognitiveFollowUpRequest({
        id: "q1",
        purpose: "read",
        resource: {},
      }),
    "followUp.resource.providerId",
    "invalid follow-up resource",
  );
});

test("context request parser validates selectors and nested budget", () => {
  const valid = parseCognitiveContextRequest({
    context: { scope: SCOPE },
    topic: "status",
    projectId: "project-1",
    planId: "plan-1",
    moduleIds: ["m1"],
    budget: budget(),
  });
  assert.deepEqual(valid.moduleIds, ["m1"]);

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    { id: "null", path: "request", value: null },
    {
      id: "unknown",
      path: "request.extra",
      value: { context: { scope: SCOPE }, topic: "x", extra: 1 },
    },
    {
      id: "empty topic",
      path: "request.topic",
      value: { context: { scope: SCOPE }, topic: "" },
    },
    {
      id: "long topic",
      path: "request.topic",
      value: { context: { scope: SCOPE }, topic: "x".repeat(2_001) },
    },
    {
      id: "empty project",
      path: "request.projectId",
      value: { context: { scope: SCOPE }, topic: "x", projectId: "" },
    },
    {
      id: "duplicate module",
      path: "request.moduleIds[1]",
      value: {
        context: { scope: SCOPE },
        topic: "x",
        moduleIds: ["m1", "m1"],
      },
    },
    {
      id: "too many modules",
      path: "request.moduleIds",
      value: {
        context: { scope: SCOPE },
        topic: "x",
        moduleIds: Array.from({ length: 65 }, (_, index) => `m${index}`),
      },
    },
    {
      id: "long module id",
      path: "request.moduleIds[0]",
      value: {
        context: { scope: SCOPE },
        topic: "x",
        moduleIds: ["x".repeat(201)],
      },
    },
    {
      id: "bad budget",
      path: "request.budget.maxDepth",
      value: {
        context: { scope: SCOPE },
        topic: "x",
        budget: { ...budget(), maxDepth: -1 },
      },
    },
    {
      id: "bad context",
      path: "request.context",
      value: { context: {}, topic: "x" },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseCognitiveContextRequest(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("evaluation request parser supports only the S1 project subject", () => {
  const parsed = parseCognitiveEvaluationRequest({
    context: { scope: SCOPE },
    subject: { kind: "project", projectId: "p" },
    moduleIds: ["m1"],
    budget: budget(),
  });
  assert.deepEqual(parsed.subject, { kind: "project", projectId: "p" });
  assert.deepEqual(parsed.moduleIds, ["m1"]);

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    {
      id: "S2 subject",
      path: "request.subject.kind",
      value: {
        context: { scope: SCOPE },
        subject: { kind: "blueprint", blueprintId: "b" },
      },
    },
    {
      id: "custom subject",
      path: "request.subject.kind",
      value: {
        context: { scope: SCOPE },
        subject: { kind: "custom", label: "x" },
      },
    },
    {
      id: "project extra",
      path: "request.subject.extra",
      value: {
        context: { scope: SCOPE },
        subject: { kind: "project", projectId: "p", extra: 1 },
      },
    },
    {
      id: "duplicate module",
      path: "request.moduleIds[1]",
      value: {
        context: { scope: SCOPE },
        subject: { kind: "project", projectId: "p" },
        moduleIds: ["m1", "m1"],
      },
    },
    {
      id: "unknown request field",
      path: "request.extra",
      value: {
        context: { scope: SCOPE },
        subject: { kind: "project", projectId: "p" },
        extra: 1,
      },
    },
    {
      id: "bad budget",
      path: "request.budget.maxDepth",
      value: {
        context: { scope: SCOPE },
        subject: { kind: "project", projectId: "p" },
        budget: { ...budget(), maxDepth: -1 },
      },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseCognitiveEvaluationRequest(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("evaluation result parser validates status and shared diagnostics", () => {
  assert.deepEqual(
    parseCognitiveEvaluationResult(EVALUATION_RESULT),
    EVALUATION_RESULT,
  );
  const cases: readonly { id: string; path: string; value: unknown }[] = [
    {
      id: "invalid status",
      path: "result.status",
      value: { ...EVALUATION_RESULT, status: "done" },
    },
    {
      id: "empty summary",
      path: "result.summary",
      value: { ...EVALUATION_RESULT, summary: "" },
    },
    {
      id: "bad findings",
      path: "result.findings",
      value: { ...EVALUATION_RESULT, findings: "none" },
    },
    {
      id: "bad references",
      path: "result.references[0].id",
      value: { ...EVALUATION_RESULT, references: [{}] },
    },
    {
      id: "bad confidence",
      path: "result.confidence.kind",
      value: { ...EVALUATION_RESULT, confidence: { kind: "guess" } },
    },
    {
      id: "bad diagnostics",
      path: "result.diagnostics.issues[0].retryable",
      value: {
        ...EVALUATION_RESULT,
        diagnostics: {
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [{}],
        },
      },
    },
    {
      id: "removed completeness field",
      path: "result.completeness",
      value: { ...EVALUATION_RESULT, completeness: "complete" },
    },
    {
      id: "unknown field",
      path: "result.extra",
      value: { ...EVALUATION_RESULT, extra: 1 },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseCognitiveEvaluationResult(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("event and event-result parsers validate payload bounds", () => {
  const event: CognitiveEvent = {
    id: "e1",
    type: "world-changed",
    occurredAt: 1,
    context: { scope: SCOPE },
    subject: { providerId: "world", resourceType: "fact", resourceId: "f1" },
  };
  assert.deepEqual(parseCognitiveEvent(event), event);
  const eventCases: readonly {
    id: string;
    path: string;
    value: unknown;
  }[] = [
    { id: "empty id", path: "event.id", value: { ...event, id: "" } },
    { id: "empty type", path: "event.type", value: { ...event, type: "" } },
    {
      id: "negative time",
      path: "event.occurredAt",
      value: { ...event, occurredAt: -1 },
    },
    {
      id: "bad subject",
      path: "event.subject.providerId",
      value: { ...event, subject: {} },
    },
    { id: "unknown", path: "event.extra", value: { ...event, extra: 1 } },
  ];
  for (const entry of eventCases) {
    expectInvalid(
      () => parseCognitiveEvent(entry.value),
      entry.path,
      entry.id,
    );
  }

  const result: CognitiveEventResult = {
    accepted: true,
    summary: "handled",
    findings: [FINDING],
    references: [evidence("e4")],
    followUp: CONTRIBUTION.followUp,
  };
  assert.deepEqual(parseCognitiveEventResult(result), result);
  const resultCases: readonly {
    id: string;
    path: string;
    value: unknown;
  }[] = [
    { id: "missing accepted", path: "result.accepted", value: {} },
    {
      id: "empty summary",
      path: "result.summary",
      value: { accepted: true, summary: "" },
    },
    {
      id: "bad findings",
      path: "result.findings[0].references",
      value: { accepted: true, findings: [{}] },
    },
    {
      id: "bad references",
      path: "result.references[0].id",
      value: { accepted: true, references: [{}] },
    },
    {
      id: "bad follow-up",
      path: "result.followUp[0].id",
      value: { accepted: true, followUp: [{}] },
    },
    {
      id: "bad diagnostics",
      path: "result.diagnostics.issues[0].retryable",
      value: {
        accepted: true,
        diagnostics: {
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [{}],
        },
      },
    },
  ];
  for (const entry of resultCases) {
    expectInvalid(
      () => parseCognitiveEventResult(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("reflection parsers validate topic, findings and diagnostics", () => {
  const request = parseCognitiveReflectionRequest({
    context: { scope: SCOPE },
    topic: "reflect",
    budget: budget(),
  });
  assert.equal(request.topic, "reflect");
  expectInvalid(
    () =>
      parseCognitiveReflectionRequest({
        context: { scope: SCOPE },
        topic: "",
      }),
    "request.topic",
    "empty reflection topic",
  );

  const result: CognitiveReflectionResult = {
    summary: "lesson",
    findings: [FINDING],
    references: [evidence("e5")],
    followUp: CONTRIBUTION.followUp,
  };
  assert.deepEqual(parseCognitiveReflectionResult(result), result);
  const resultCases: readonly {
    id: string;
    path: string;
    value: unknown;
  }[] = [
    {
      id: "bad findings",
      path: "result.findings[0].references",
      value: { ...result, findings: [{}] },
    },
    {
      id: "removed completeness field",
      path: "result.completeness",
      value: { ...result, completeness: "complete" },
    },
    {
      id: "bad follow-up",
      path: "result.followUp[0].id",
      value: { ...result, followUp: [{}] },
    },
  ];
  for (const entry of resultCases) {
    expectInvalid(
      () => parseCognitiveReflectionResult(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("context contribution parser validates summaries, arrays and optional parts", () => {
  assert.deepEqual(
    parseCognitiveContextContribution(CONTRIBUTION),
    CONTRIBUTION,
  );
  const withDiagnostics = parseCognitiveContextContribution({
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
  });
  assert.equal(withDiagnostics.diagnostics?.truncated, true);

  const cases: readonly { id: string; path: string; value: unknown }[] = [
    {
      id: "empty summary",
      path: "contribution.summary",
      value: { ...CONTRIBUTION, summary: "" },
    },
    {
      id: "bad findings",
      path: "contribution.findings",
      value: { ...CONTRIBUTION, findings: "none" },
    },
    {
      id: "bad finding",
      path: "contribution.findings[0].references",
      value: { ...CONTRIBUTION, findings: [{}] },
    },
    {
      id: "bad references",
      path: "contribution.references[0].id",
      value: { ...CONTRIBUTION, references: [{}] },
    },
    {
      id: "bad state",
      path: "contribution.state.headline",
      value: { ...CONTRIBUTION, state: {} },
    },
    {
      id: "bad follow-up",
      path: "contribution.followUp[0].id",
      value: { ...CONTRIBUTION, followUp: [{}] },
    },
    {
      id: "removed completeness",
      path: "contribution.completeness",
      value: { ...CONTRIBUTION, completeness: "complete" },
    },
    {
      id: "unknown field",
      path: "contribution.extra",
      value: { ...CONTRIBUTION, extra: 1 },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseCognitiveContextContribution(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("shared readers reject non-plain objects, symbols and sparse arrays", () => {
  const descriptor = { id: "m", version: "v", purposes: [] as string[] };
  expectInvalid(
    () =>
      parseCognitiveModuleDescriptor(
        Object.assign(Object.create({}), descriptor),
      ),
    "module",
    "non-plain object",
  );
  expectInvalid(
    () =>
      parseCognitiveModuleDescriptor({
        ...descriptor,
        [Symbol("hidden")]: true,
      }),
    "module",
    "symbol key",
  );
  const sparse = new Array(1);
  expectInvalid(
    () =>
      parseCognitiveModuleDescriptor({
        ...descriptor,
        purposes: sparse,
      }),
    "module.purposes",
    "sparse array",
  );
  const withProperty = ["p"];
  (withProperty as unknown as Record<string, unknown>).extra = true;
  expectInvalid(
    () =>
      parseCognitiveModuleDescriptor({
        ...descriptor,
        purposes: withProperty,
      }),
    "module.purposes",
    "array property",
  );
  const withSymbol = ["p"];
  (withSymbol as unknown as Record<symbol, unknown>)[Symbol("hidden")] = true;
  expectInvalid(
    () =>
      parseCognitiveModuleDescriptor({
        ...descriptor,
        purposes: withSymbol,
      }),
    "module.purposes",
    "array symbol",
  );
});

test("optional contribution, finding and state fields remain optional", () => {
  const minimalFinding = {
    id: "f-min",
    kind: "note",
    summary: "minimal",
    references: [],
  };
  assert.deepEqual(parseCognitiveFinding(minimalFinding), minimalFinding);

  const state = parseCognitiveStateSummary({
    headline: "state",
    planId: "plan-1",
    phase: "design",
  });
  assert.equal(state.planId, "plan-1");
  assert.equal(state.phase, "design");

  const minimal = parseCognitiveContextContribution({
    summary: "minimal",
    findings: [],
    references: [],
  });
  assert.equal(minimal.state, undefined);
  assert.equal(minimal.followUp, undefined);
  assert.equal(minimal.diagnostics, undefined);

  const reflection = parseCognitiveReflectionResult({
    summary: "minimal",
    findings: [],
    references: [],
  });
  assert.equal(reflection.followUp, undefined);
  assert.equal(reflection.diagnostics, undefined);
});

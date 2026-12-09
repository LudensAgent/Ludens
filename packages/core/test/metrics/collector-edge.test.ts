import assert from "node:assert/strict";
import test from "node:test";

import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import type { RuntimeMetricFact } from "@ludensagent/core/metrics/types.ts";

function fact(
  overrides: Partial<RuntimeMetricFact> = {}
): RuntimeMetricFact {
  return {
    operationId: "op_1",
    attemptId: "attempt_1",
    kind: "model",
    scope: "main",
    ownerSessionId: "ses_main",
    sessionId: "ses_main",
    outcome: "success",
    ...overrides,
  };
}

test("nested usage/count shapes and identifiers are strictly bounded", () => {
  const invalid: Array<{ name: string; value: unknown }> = [
    {
      name: "non-plain usage",
      value: {
        ...fact(),
        usage: new (class Usage {
          inputTokens = 1;
        })(),
      },
    },
    {
      name: "counts too many keys",
      value: {
        ...fact(),
        counts: Object.fromEntries(
          Array.from({ length: 17 }, (_, index) => [`key_${index}`, 1])
        ),
      },
    },
    {
      name: "negative count",
      value: { ...fact(), counts: { completed: -1 } },
    },
    {
      name: "non-plain counts",
      value: {
        ...fact(),
        counts: new (class Counts {
          completed = 1;
        })(),
      },
    },
    { name: "empty owner", value: { ...fact(), ownerSessionId: "" } },
    {
      name: "oversized session",
      value: { ...fact(), sessionId: "x".repeat(257) },
    },
    { name: "empty run id", value: { ...fact(), runId: "" } },
    {
      name: "invalid completeness",
      value: { ...fact(), completeness: "partial-ish" },
    },
    {
      name: "oversized task id",
      value: { ...fact(), taskId: "x".repeat(257) },
    },
  ];
  const metrics = createMetricsCollector();
  for (const item of invalid) {
    assert.deepEqual(
      metrics.record(item.value as RuntimeMetricFact),
      { accepted: false, reason: "invalid" },
      item.name
    );
  }
});

test("distinct count labels are capped per kind with a diagnostic", () => {
  const diagnostics: string[] = [];
  const metrics = createMetricsCollector({
    maxCountKeys: 2,
    onDiagnostic: (item) => diagnostics.push(item.kind),
  });
  assert.deepEqual(
    metrics.record(
      fact({
        kind: "tool_batch",
        counts: { alpha: 1, beta: 1, gamma: 1 },
      })
    ),
    { accepted: true }
  );
  const counts = metrics.snapshot().byKind.tool_batch.counts;
  assert.deepEqual(counts, { alpha: 1, beta: 1 });
  assert.deepEqual(diagnostics, ["count_limit"]);

  assert.deepEqual(
    metrics.record(
      fact({
        operationId: "op_2",
        kind: "tool_batch",
        counts: { alpha: 1, gamma: 1 },
      })
    ),
    { accepted: true }
  );
  assert.deepEqual(metrics.snapshot().byKind.tool_batch.counts, {
    alpha: 2,
    beta: 1,
  });
});

test("observed and zero-estimate values are distinguishable", () => {
  const metrics = createMetricsCollector();
  const before = metrics.snapshot().byKind;
  assert.equal(before.tool_handler.observed, false);
  assert.equal(before.context_build.observed, false);
  assert.equal(
    "estimatedInputTokensTotal" in before.context_build,
    false
  );

  metrics.record(
    fact({
      kind: "context_build",
      estimatedInputTokens: 0,
      counts: { selectedEntries: 0 },
    })
  );
  const after = metrics.snapshot().byKind;
  assert.equal(after.context_build.observed, true);
  assert.equal(after.context_build.estimatedInputTokensTotal, 0);
  assert.equal(after.context_build.partialCount, 0);
  assert.equal(after.tool_handler.observed, false);
});

test("a throwing diagnostic sink does not change a duplicate result", () => {
  const metrics = createMetricsCollector({
    onDiagnostic: () => {
      throw new Error("sink failure");
    },
  });
  const item = fact();
  assert.deepEqual(metrics.record(item), { accepted: true });
  assert.deepEqual(metrics.record(item), {
    accepted: false,
    reason: "duplicate",
  });
});

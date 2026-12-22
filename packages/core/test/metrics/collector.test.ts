import assert from "node:assert/strict";
import test from "node:test";

import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import type {
  MetricsDiagnostic,
  RuntimeMetricFact,
} from "@ludensagent/core/metrics/types.ts";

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

test("aggregates model usage with explicit missing-usage coverage", () => {
  const metrics = createMetricsCollector({ clock: () => 42 });
  const facts: RuntimeMetricFact[] = [
    fact({
      operationId: "op_1",
      durationMs: 10,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    }),
    fact({
      operationId: "op_2",
      durationMs: 20,
      usage: {
        inputTokens: 4,
        outputTokens: 5,
        totalTokens: 9,
        cacheReadTokens: 2,
        cacheMissTokens: 2,
        cacheWriteTokens: 1,
        reasoningTokens: 3,
      },
    }),
    fact({ operationId: "op_3", durationMs: 30, outcome: "error" }),
  ];
  for (const item of facts) {
    assert.deepEqual(metrics.record(item), { accepted: true });
  }

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.generatedAt, 42);
  assert.deepEqual(snapshot.totals, { facts: 3, invalid: 0, duplicates: 0 });
  assert.deepEqual(snapshot.usage, {
    reportedInputTokens: 5,
    reportedOutputTokens: 7,
    reportedCacheReadTokens: 2,
    reportedCacheMissTokens: 2,
    reportedCacheWriteTokens: 1,
    callsWithUsage: 2,
    callsWithoutUsage: 1,
    callsWithCacheUsage: 1,
    callsWithCacheMissUsage: 1,
    callsWithCacheWriteUsage: 1,
    totalCalls: 3,
  });
  assert.deepEqual(snapshot.byKind.model.outcomes, {
    success: 2,
    error: 1,
    cancelled: 0,
    rejected: 0,
  });
  assert.equal(snapshot.byKind.model.duration.count, 3);
  assert.equal(snapshot.byKind.model.duration.totalMs, 60);
  assert.equal(snapshot.byKind.tool_batch.calls, 0);
  assert.equal(snapshot.byKind.tool_batch.duration.sampleCount, 0);
});

test("duplicate operationId/attemptId pairs do not double count", () => {
  const diagnostics: MetricsDiagnostic[] = [];
  const metrics = createMetricsCollector({
    onDiagnostic: (item) => diagnostics.push(item),
  });
  const item = fact({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  assert.deepEqual(metrics.record(item), { accepted: true });
  assert.deepEqual(metrics.record(item), {
    accepted: false,
    reason: "duplicate",
  });
  assert.deepEqual(
    metrics.record({ ...item, attemptId: "attempt_2" }),
    { accepted: true }
  );

  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.totals, { facts: 2, invalid: 0, duplicates: 1 });
  assert.equal(snapshot.usage.totalCalls, 2);
  assert.equal(snapshot.usage.reportedInputTokens, 2);
  assert.equal(diagnostics[0]?.kind, "duplicate");
});

test("invalid facts are rejected without partial aggregation", () => {
  const invalid: Array<{ name: string; value: unknown }> = [
    { name: "non-object", value: null },
    { name: "missing operation", value: { ...fact(), operationId: "" } },
    { name: "unknown kind", value: { ...fact(), kind: "other" } },
    { name: "unknown outcome", value: { ...fact(), outcome: "done" } },
    { name: "bad scope", value: { ...fact(), scope: "world" } },
    { name: "negative duration", value: { ...fact(), durationMs: -1 } },
    {
      name: "bad usage",
      value: {
        ...fact(),
        usage: { inputTokens: -1, outputTokens: 0, totalTokens: 0 },
      },
    },
    {
      name: "negative reasoningTokens",
      value: {
        ...fact(),
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          reasoningTokens: -1,
        },
      },
    },
    {
      name: "unknown usage key",
      value: {
        ...fact(),
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          extra: 1,
        },
      },
    },
    {
      name: "bad counts key",
      value: { ...fact(), counts: { "bad key": 1 } },
    },
    {
      name: "negative estimated tokens",
      value: { ...fact(), estimatedInputTokens: -1 },
    },
    { name: "non-boolean truncated", value: { ...fact(), truncated: 1 } },
  ];
  const metrics = createMetricsCollector();
  for (const item of invalid) {
    assert.deepEqual(
      metrics.record(item.value as RuntimeMetricFact),
      { accepted: false, reason: "invalid" },
      item.name
    );
  }
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.totals.invalid, invalid.length);
  assert.equal(snapshot.totals.facts, 0);
  assert.equal(snapshot.usage.totalCalls, 0);
});

test("a hostile fact getter is rejected instead of throwing", () => {
  const hostile = new Proxy(fact(), {
    get(target, property, receiver) {
      if (property === "durationMs") {
        throw new Error("hostile getter");
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const metrics = createMetricsCollector();
  assert.deepEqual(metrics.record(hostile), {
    accepted: false,
    reason: "invalid",
  });
  assert.equal(metrics.snapshot().totals.invalid, 1);
});

test("dedupe is bounded and evicts the oldest key", () => {
  const metrics = createMetricsCollector({ maxDedupeKeys: 1 });
  const first = fact({ operationId: "op_a" });
  const second = fact({ operationId: "op_b" });
  assert.deepEqual(metrics.record(first), { accepted: true });
  assert.deepEqual(metrics.record(second), { accepted: true });
  assert.deepEqual(metrics.record(first), { accepted: true });
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.totals.facts, 3);
  assert.equal(snapshot.totals.duplicates, 0);
});

test("duration percentiles wait for the minimum sample count", () => {
  const metrics = createMetricsCollector({ minPercentileSamples: 3 });
  for (const [index, durationMs] of [10, 20].entries()) {
    metrics.record(fact({ operationId: `op_${index}`, durationMs }));
  }
  let duration = metrics.snapshot().byKind.tool_handler.duration;
  assert.equal(duration.count, 0);
  for (const [index, durationMs] of [10, 20].entries()) {
    metrics.record(
      fact({
        operationId: `handler_${index}`,
        kind: "tool_handler",
        durationMs,
      })
    );
  }
  duration = metrics.snapshot().byKind.tool_handler.duration;
  assert.equal(duration.p50Ms, undefined);
  assert.equal(duration.p95Ms, undefined);

  metrics.record(
    fact({ operationId: "handler_2", kind: "tool_handler", durationMs: 30 })
  );
  duration = metrics.snapshot().byKind.tool_handler.duration;
  assert.equal(duration.p50Ms, 20);
  assert.equal(duration.p95Ms, 30);
  assert.equal(duration.sampleCount, 3);
});

test("duration samples are bounded while totals stay complete", () => {
  const metrics = createMetricsCollector({ maxDurationSamples: 2 });
  for (const [index, durationMs] of [10, 20, 30].entries()) {
    metrics.record(fact({ operationId: `op_${index}`, durationMs }));
  }
  const duration = metrics.snapshot().byKind.model.duration;
  assert.equal(duration.count, 3);
  assert.equal(duration.totalMs, 60);
  assert.equal(duration.minMs, 10);
  assert.equal(duration.maxMs, 30);
  assert.equal(duration.sampleCount, 2);
});

test("counts aggregate and snapshots are defensive copies", () => {
  const metrics = createMetricsCollector();
  metrics.record(
    fact({
      kind: "tool_batch",
      counts: { requested: 2, completed: 1, failed: 1 },
    })
  );
  metrics.record(
    fact({
      operationId: "op_2",
      kind: "tool_batch",
      counts: { requested: 1, completed: 1 },
    })
  );
  const first = metrics.snapshot();
  assert.deepEqual(first.byKind.tool_batch.counts, {
    requested: 3,
    completed: 2,
    failed: 1,
  });

  first.byKind.tool_batch.counts!.requested = 999;
  first.usage.reportedInputTokens = 999;
  first.byKind.tool_batch.outcomes.success = 999;
  const second = metrics.snapshot();
  assert.equal(second.byKind.tool_batch.counts?.requested, 3);
  assert.equal(second.usage.reportedInputTokens, 0);
  assert.equal(second.byKind.tool_batch.outcomes.success, 2);
});

test("reset clears aggregates, dedupe, and counters", () => {
  const metrics = createMetricsCollector();
  metrics.record(fact());
  metrics.record(fact());
  metrics.reset();
  assert.deepEqual(metrics.snapshot().totals, {
    facts: 0,
    invalid: 0,
    duplicates: 0,
  });
  assert.deepEqual(metrics.record(fact()), { accepted: true });
});

test("collector options are validated", () => {
  const invalid: Array<{ name: string; options: unknown }> = [
    { name: "zero dedupe", options: { maxDedupeKeys: 0 } },
    { name: "zero samples", options: { maxDurationSamples: 0 } },
    { name: "zero percentile", options: { minPercentileSamples: 0 } },
    { name: "zero count keys", options: { maxCountKeys: 0 } },
    { name: "non-function clock", options: { clock: 1 } },
    { name: "non-function diagnostic", options: { onDiagnostic: 1 } },
    { name: "non-object", options: null },
  ];
  for (const item of invalid) {
    assert.throws(
      () => createMetricsCollector(item.options as never),
      item.name
    );
  }
});

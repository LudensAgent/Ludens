import assert from "node:assert/strict";
import test from "node:test";

import {
  createMetricsCollector,
  type RuntimeMetricFact,
} from "@ludensagent/core/metrics/index.ts";
import { diagnoseOptimization } from "@ludensagent/core/metrics/advisor.ts";

let sequence = 0;

function fact(
  overrides: Partial<RuntimeMetricFact> &
    Pick<RuntimeMetricFact, "kind">
): RuntimeMetricFact {
  sequence += 1;
  return {
    operationId: `op_${sequence}`,
    attemptId: "attempt_1",
    scope: "main",
    ownerSessionId: "ses_owner",
    sessionId: "ses_owner",
    outcome: "success",
    ...overrides,
  };
}

function snapshotOf(facts: RuntimeMetricFact[], minSamples?: number) {
  const collector = createMetricsCollector({ clock: () => 5_000 });
  for (const item of facts) {
    collector.record(item);
  }
  return {
    snapshot: collector.snapshot(),
    diagnosis: diagnoseOptimization(collector.snapshot(), {
      ...(minSamples === undefined ? {} : { minSamples }),
    }),
  };
}

test("insufficient samples return insufficient_data without advice", () => {
  const { diagnosis } = snapshotOf([
    fact({ kind: "model", durationMs: 10 }),
  ]);
  assert.equal(diagnosis.status, "insufficient_data");
  assert.deepEqual(diagnosis.advice, []);
  assert.deepEqual(diagnosis.dataGaps, ["sample_count_below_minimum"]);
  assert.equal(diagnosis.coverage.modelUsage, 0);
});

test("a context build share above the threshold produces one hypothesis", () => {
  const facts: RuntimeMetricFact[] = [];
  for (let index = 0; index < 20; index += 1) {
    facts.push(fact({ kind: "context_build", durationMs: 100 }));
  }
  for (let index = 0; index < 5; index += 1) {
    facts.push(fact({ kind: "model", durationMs: 10 }));
  }
  const { diagnosis } = snapshotOf(facts);
  assert.equal(diagnosis.status, "ok");
  assert.deepEqual(
    diagnosis.advice.map((item) => item.id),
    ["context_build_share"]
  );
  const advice = diagnosis.advice[0];
  assert.equal(advice.scope, "context");
  assert.equal(advice.evidence.sampleCount, 20);
  assert.equal(advice.evidence.window.endedAt, 5_000);
  assert.equal(
    (advice.evidence.metrics.share as number) > 0.95,
    true
  );
  assert.equal(advice.verification.includes("bounded experiment"), true);
});

test("a high tool batch without handler data reports a gap, not a tool verdict", () => {
  const facts: RuntimeMetricFact[] = [];
  for (let index = 0; index < 20; index += 1) {
    facts.push(fact({ kind: "tool_batch", durationMs: 50 }));
  }
  for (let index = 0; index < 5; index += 1) {
    facts.push(fact({ kind: "context_build", durationMs: 10 }));
  }
  const { diagnosis } = snapshotOf(facts);
  assert.equal(diagnosis.status, "insufficient_data");
  assert.deepEqual(diagnosis.advice, []);
  assert.equal(
    diagnosis.dataGaps.includes("tool_handler_duration_missing"),
    true
  );
});

test("a high tool batch with handler data produces a tool hypothesis", () => {
  const facts: RuntimeMetricFact[] = [];
  for (let index = 0; index < 20; index += 1) {
    facts.push(fact({ kind: "tool_batch", durationMs: 50 }));
    facts.push(fact({ kind: "tool_handler", durationMs: 5 }));
  }
  const { diagnosis } = snapshotOf(facts);
  assert.equal(diagnosis.status, "ok");
  assert.deepEqual(
    diagnosis.advice.map((item) => item.id),
    ["tool_batch_without_handler"]
  );
  assert.equal(diagnosis.advice[0].evidence.metrics.handlerCount, 20);
});

test("cache advice requires complete cache reporting", () => {
  const complete = Array.from({ length: 20 }, () =>
    fact({
      kind: "model",
      durationMs: 10,
      usage: {
        inputTokens: 1_000,
        outputTokens: 10,
        totalTokens: 1_010,
        cacheReadTokens: 0,
      },
    })
  );
  const low = snapshotOf(complete).diagnosis;
  assert.equal(low.status, "ok");
  assert.deepEqual(
    low.advice.map((item) => item.id),
    ["cache_low_hit"]
  );
  assert.equal(low.coverage.modelUsage, 1);

  const incomplete = Array.from({ length: 20 }, () =>
    fact({
      kind: "model",
      durationMs: 10,
      usage: {
        inputTokens: 1_000,
        outputTokens: 10,
        totalTokens: 1_010,
      },
    })
  );
  const missing = snapshotOf(incomplete).diagnosis;
  assert.equal(missing.status, "insufficient_data");
  assert.equal(
    missing.dataGaps.includes("cache_coverage_incomplete"),
    true
  );
  assert.deepEqual(missing.advice, []);
});

test("a dominant non-tail cache break produces an attribution hypothesis", () => {
  const dominant = Array.from({ length: 16 }, () =>
    fact({ kind: "context_build", counts: { cacheBreak_tools: 1 } })
  ).concat(
    Array.from({ length: 4 }, () =>
      fact({ kind: "context_build", counts: { cacheBreak_tail: 1 } })
    )
  );
  const diagnosis = snapshotOf(dominant).diagnosis;
  const advice = diagnosis.advice.find(
    (item) => item.id === "cache_break_attribution"
  );
  assert.ok(advice !== undefined);
  assert.equal(advice.evidence.metrics.dominantBreak, "tools");
  assert.equal(advice.evidence.metrics.dominantCount, 16);
  assert.equal(advice.evidence.metrics.totalBreaks, 20);
  assert.equal(advice.evidence.metrics.share, 0.8);

  const tailOnly = Array.from({ length: 20 }, () =>
    fact({ kind: "context_build", counts: { cacheBreak_tail: 1 } })
  );
  assert.equal(
    snapshotOf(tailOnly).diagnosis.advice.some(
      (item) => item.id === "cache_break_attribution"
    ),
    false
  );

  const identical = Array.from({ length: 20 }, () =>
    fact({ kind: "context_build", counts: { cacheBreak_none: 1 } })
  );
  assert.equal(
    snapshotOf(identical).diagnosis.advice.some(
      (item) => item.id === "cache_break_attribution"
    ),
    false
  );
});

test("research missing-report share produces a research hypothesis", () => {
  const facts = Array.from({ length: 20 }, (_, index) =>
    fact({
      kind: "research",
      durationMs: 5,
      outcome: index < 5 ? "error" : "success",
      counts: index < 5 ? { missing_report: 1 } : { completed: 1 },
    })
  );
  const { diagnosis } = snapshotOf(facts);
  assert.equal(diagnosis.status, "ok");
  assert.deepEqual(
    diagnosis.advice.map((item) => item.id),
    ["research_missing_report"]
  );
  assert.equal(diagnosis.advice[0].evidence.metrics.missingReport, 5);
});

test("a healthy snapshot returns ok with no forced advice", () => {
  const facts = Array.from({ length: 20 }, () =>
    fact({
      kind: "model",
      durationMs: 10,
      usage: {
        inputTokens: 1_000,
        outputTokens: 10,
        totalTokens: 1_010,
        cacheReadTokens: 500,
      },
    })
  );
  const { diagnosis } = snapshotOf(facts);
  assert.equal(diagnosis.status, "ok");
  assert.deepEqual(diagnosis.advice, []);
  assert.deepEqual(diagnosis.dataGaps, []);
  assert.equal(diagnosis.sampleCount, 20);
  assert.equal(diagnosis.coverage.duration, 1);
});

test("the advisor rejects an invalid sample threshold", () => {
  const { snapshot } = snapshotOf([]);
  for (const minSamples of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => diagnoseOptimization(snapshot, { minSamples }),
      TypeError,
      String(minSamples)
    );
  }
});

test("tool handler coverage reflects measured durations, not mere presence", () => {
  const facts: RuntimeMetricFact[] = [];
  for (let index = 0; index < 20; index += 1) {
    facts.push(fact({ kind: "tool_batch", durationMs: 50 }));
    facts.push(fact({ kind: "tool_handler" }));
  }
  const { diagnosis } = snapshotOf(facts);
  assert.equal(diagnosis.coverage.toolHandler, 0);
  assert.equal(
    diagnosis.dataGaps.includes("tool_handler_duration_missing"),
    true
  );
  assert.equal(diagnosis.status, "insufficient_data");
});

test("any missing field keeps the diagnosis insufficient even with advice", () => {
  const facts: RuntimeMetricFact[] = [];
  for (let index = 0; index < 20; index += 1) {
    facts.push(fact({ kind: "tool_batch", durationMs: 50 }));
    facts.push(fact({ kind: "tool_handler", durationMs: 5 }));
    facts.push(
      fact({
        kind: "model",
        durationMs: 10,
        usage: {
          inputTokens: 1_000,
          outputTokens: 10,
          totalTokens: 1_010,
        },
      })
    );
  }
  const { diagnosis } = snapshotOf(facts);
  assert.equal(diagnosis.status, "insufficient_data");
  assert.deepEqual(
    diagnosis.advice.map((item) => item.id),
    ["tool_batch_without_handler"]
  );
  assert.equal(
    diagnosis.dataGaps.includes("cache_coverage_incomplete"),
    true
  );
});

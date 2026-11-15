import assert from "node:assert/strict";
import test from "node:test";

import { runDiagnostics } from "../../../../examples/p8-diagnostics/run-diagnostics.ts";

test("the diagnostics example reports bounded mechanism data and advice", async () => {
  const report = await runDiagnostics({
    iterations: 3,
    hookEvents: 10,
    minSamples: 3,
  });
  assert.equal(report.formatVersion, 1);
  assert.equal(report.hooks.events, 10);
  assert.equal(report.hooks.handlerCompleted, 10);
  assert.equal(report.hooks.handlerDropped, 0);
  assert.equal(report.hooks.handlerTimedOut, 0);
  assert.equal(Number.isFinite(report.hooks.baselineMs), true);
  assert.equal(Number.isFinite(report.hooks.managerOnlyMs), true);
  assert.equal(Number.isFinite(report.hooks.withHandlerMs), true);
  assert.equal(report.research.iterations, 3);
  assert.equal(report.research.completedRuns, 6);
  assert.equal(report.research.directUsageCoverage, 1);
  assert.equal(report.research.delegatedUsageCoverage, 1);
  assert.equal(Number.isFinite(report.research.directMs), true);
  assert.equal(Number.isFinite(report.research.delegatedMs), true);
  assert.equal(Number.isFinite(report.research.acceptanceMs), true);
  assert.equal(report.context.mainSampleMessages > 0, true);
  assert.equal(report.context.mainSerializedBytes > 0, true);
  assert.equal(report.context.childRequestSamples, 6);
  assert.equal(report.context.childMaxSerializedBytes > 0, true);
  assert.equal(Number.isFinite(report.mainEventWaitMs), true);
  assert.equal(report.diagnosis.status, "ok");
  assert.equal(report.diagnosis.sampleCount, 12);
  assert.equal(report.diagnosis.coverage.modelUsage, 1);
  assert.equal(report.diagnosis.coverage.duration, 1);
  assert.deepEqual(report.diagnosis.advice, []);
  assert.deepEqual(report.diagnosis.dataGaps, []);
});

test("the diagnostics example reports insufficient_data for small default samples", async () => {
  const report = await runDiagnostics({
    iterations: 3,
    hookEvents: 3,
  });
  assert.equal(report.diagnosis.status, "insufficient_data");
  assert.deepEqual(report.diagnosis.advice, []);
  assert.equal(
    report.diagnosis.dataGaps.includes("sample_count_below_minimum"),
    true
  );
});

test("the diagnostics example rejects invalid scenario bounds", async () => {
  for (const options of [
    { iterations: 0 },
    { iterations: 1.5 },
    { hookEvents: 0 },
    { hookEvents: -1 },
  ]) {
    await assert.rejects(
      runDiagnostics(options),
      TypeError,
      JSON.stringify(options)
    );
  }
});

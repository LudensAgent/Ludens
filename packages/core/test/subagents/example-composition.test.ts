import assert from "node:assert/strict";
import test from "node:test";

import { runResearchSmoke } from "../../../../examples/research-runtime/run-smoke.ts";

test("the reference research composition runs end to end", async () => {
  const result = await runResearchSmoke();
  assert.equal(result.status, "completed");
  assert.equal(result.delivered, 1);
  assert.equal(result.wakeups, 1);
  assert.equal(result.subsequentRun, true);
  assert.equal(result.executionId.startsWith("exec_"), true);
  assert.equal(result.released, true);
  assert.equal(result.resourceReleased, true);
  assert.equal(result.redelivered, 0);
  assert.equal(
    result.observationSummary?.includes("Reference smoke result."),
    true
  );
  assert.equal(
    result.observationSummary?.includes("limitations:"),
    true
  );
  assert.equal(
    result.observationSummary?.includes("evidence: ev_smoke"),
    true
  );

  const withoutAdmission = await runResearchSmoke({ admission: false });
  assert.equal(withoutAdmission.status, "completed");
  assert.equal(withoutAdmission.resourceReleased, true);

  const blocked = await runResearchSmoke({ blockedAdmission: true });
  assert.equal(blocked.status, "rejected");
  assert.equal(
    blocked.reason?.includes("admission") === true,
    true
  );
  assert.equal(blocked.reasonCode, "admission_busy");

  const failingRelease = await runResearchSmoke({
    blockedAdmission: true,
    failingRelease: true,
  });
  assert.equal(failingRelease.status, "rejected");
  assert.equal(failingRelease.reasonCode, "admission_busy");
  assert.equal(
    failingRelease.reason?.includes(
      "resource release failed: smoke release failure"
    ),
    true
  );
  assert.equal(blocked.released, true);
  assert.equal(blocked.resourceReleased, true);
});

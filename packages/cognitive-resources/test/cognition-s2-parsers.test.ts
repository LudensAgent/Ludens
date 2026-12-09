import assert from "node:assert/strict";
import { test } from "node:test";

import { parseValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/validation";
import { sameResourceRef } from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  evidence,
  expectInvalid,
} from "./cognition-test-helpers.ts";
import {
  parseDesignAlternative,
  parseDesignCoverage,
  parseDesignRequirement,
  parseDesignResourceEstimate,
  parseDesignRisk,
  parseDesignStudy,
  parseDesignTradeoff,
} from "@ludensagent/cognitive-resources/cognition/design/validation";
import {
  parseCreatePlanInput,
  parsePlan,
  parsePlanActivity,
  parsePlanAssumption,
  parsePlanRevision,
  parsePlanRevisionInput,
  parseRevisePlanOptions,
} from "@ludensagent/cognitive-resources/cognition/planning/validation";

const REQUIREMENT = {
  id: "req-1",
  statement: "has a roof",
  kind: "functional" as const,
  priority: "required" as const,
};

const COVERAGE = {
  requirementId: "req-1",
  status: "uncovered" as const,
  evidence: [],
};

const ALTERNATIVE = {
  id: "a1",
  title: "flat roof",
  summary: "simple",
  coverage: [COVERAGE],
  constraints: [],
  tradeoffs: [],
  risks: [],
  resourceEstimates: [],
  spatialRefs: [],
  evidence: [],
};

test("design parsers are callable through their default seam", () => {
  assert.equal(parseDesignRequirement(REQUIREMENT).id, "req-1");
  assert.equal(parseDesignCoverage(COVERAGE).status, "uncovered");
  assert.equal(
    parseDesignTradeoff({
      id: "t1",
      dimension: "cost",
      summary: "cheap",
    }).id,
    "t1",
  );
  assert.equal(
    parseDesignRisk({
      id: "r1",
      kind: "unknown",
      description: "unknown",
      severity: "unknown",
      likelihood: "unknown",
      confidence: { kind: "unknown" },
    }).severity,
    "unknown",
  );
  assert.equal(
    parseDesignResourceEstimate({
      id: "e1",
      resource: {
        providerId: "world",
        resourceType: "material",
        resourceId: "planks",
      },
      confidence: { kind: "unknown" },
    }).amount,
    undefined,
  );
  assert.equal(
    parseDesignAlternative(ALTERNATIVE).coverage[0]?.status,
    "uncovered",
  );

  const study = parseDesignStudy({
    id: "study-1",
    revision: "study-r1",
    projectId: "project-1",
    requirements: [REQUIREMENT],
    alternatives: [ALTERNATIVE],
    evidence: [],
    createdAt: 1,
  });
  assert.equal(study.alternatives.length, 1);
});

test("planning parsers are callable through their default seam", () => {
  const assumption = {
    id: "a1",
    statement: "site is stable",
    status: "unknown" as const,
    evidence: [],
  };
  assert.equal(parsePlanAssumption(assumption).status, "unknown");
  const activity = {
    id: "act-1",
    objective: "build",
    dependsOn: [],
    resourceRequirements: [],
    constraints: [],
    validation: [],
  };
  assert.equal(parsePlanActivity(activity).id, "act-1");

  const input = {
    id: "rev-1",
    revision: "v1",
    status: "draft" as const,
    activities: [activity],
    createdAt: 1,
  };
  assert.equal(parsePlanRevisionInput(input).id, "rev-1");
  assert.equal(parsePlanRevision(input).id, "rev-1");
  const plan = parsePlan({
    id: "plan-1",
    projectId: "project-1",
    revisions: [input],
    currentRevisionId: "rev-1",
  });
  assert.equal(plan.currentRevisionId, "rev-1");
  assert.equal(
    parseCreatePlanInput({
      id: "plan-1",
      projectId: "project-1",
      revision: input,
    }).id,
    "plan-1",
  );
  assert.equal(
    parseRevisePlanOptions({
      expectedCurrentRevisionId: "rev-1",
    }).expectedCurrentRevisionId,
    "rev-1",
  );
});

test("validation conditions require evidence for satisfied or violated claims", () => {
  const base = {
    id: "v1",
    statement: "wall exists",
    kind: "observation" as const,
    status: "pending" as const,
    evidence: [],
  };
  assert.equal(parseValidationCondition(base).status, "pending");
  assert.equal(
    parseValidationCondition({
      ...base,
      status: "satisfied",
      evidence: [evidence("wall")],
    }).status,
    "satisfied",
  );
  expectInvalid(
    () => parseValidationCondition({ ...base, status: "satisfied" }),
    "validationCondition.evidence",
    "satisfied without evidence",
  );
  expectInvalid(
    () => parseValidationCondition({ ...base, status: "violated" }),
    "validationCondition.evidence",
    "violated without evidence",
  );
});

test("sameResourceRef distinguishes absent and present refs", () => {
  assert.equal(sameResourceRef(undefined, undefined), true);
  assert.equal(
    sameResourceRef(undefined, {
      providerId: "p",
      resourceType: "t",
      resourceId: "r",
    }),
    false,
  );
});

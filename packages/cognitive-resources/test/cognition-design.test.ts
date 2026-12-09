import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareDesignAlternatives,
  createDesignStudy,
  type CreateDesignStudyInput,
  type DesignAlternative,
  type DesignCoverage,
  type DesignRequirement,
} from "@ludensagent/cognitive-resources/cognition";
import {
  evidence,
  expectInvalid,
} from "./cognition-test-helpers.ts";

function requirement(
  id: string,
  priority: DesignRequirement["priority"] = "required",
): DesignRequirement {
  return {
    id,
    statement: id,
    kind: "functional",
    priority,
  };
}

function coverage(
  requirementId: string,
  status: DesignCoverage["status"] = "covered",
  evidenceRefs: readonly ReturnType<typeof evidence>[] = status === "covered" ||
  status === "partial"
    ? [evidence(`cov-${requirementId}`)]
    : [],
): DesignCoverage {
  return {
    requirementId,
    status,
    evidence: evidenceRefs,
  };
}

function alternative(
  id: string,
  coverageEntries: readonly DesignCoverage[],
  overrides: Partial<DesignAlternative> = {},
): DesignAlternative {
  return {
    id,
    title: id,
    summary: `alternative ${id}`,
    coverage: coverageEntries,
    constraints: [],
    tradeoffs: [],
    risks: [],
    resourceEstimates: [],
    spatialRefs: [],
    evidence: [],
    ...overrides,
  };
}

function study(
  overrides: Partial<CreateDesignStudyInput> = {},
): CreateDesignStudyInput {
  return {
    id: "study-1",
    revision: "study-r1",
    projectId: "project-1",
    requirements: [requirement("req-1"), requirement("req-2", "preferred")],
    alternatives: [
      alternative("a", [coverage("req-1"), coverage("req-2", "partial")]),
      alternative("b", [
        coverage("req-1", "uncovered"),
        coverage("req-2", "unknown"),
      ]),
    ],
    at: 1,
    ...overrides,
  };
}

test("design study records multiple alternatives and complete coverage", () => {
  const design = createDesignStudy(study());
  assert.equal(design.alternatives.length, 2);
  assert.ok(Object.isFrozen(design));
  assert.ok(Object.isFrozen(design.alternatives[0]));

  const comparison = compareDesignAlternatives(design);
  assert.equal(comparison.alternatives.length, 2);
  const first = comparison.alternatives[0];
  assert.equal(first?.alternativeId, "a");
  assert.equal(first?.coveredRequired, 1);
  assert.equal(first?.partialRequired, 0);
  assert.equal(first?.uncoveredRequired, 0);
  assert.equal(first?.unknownRequired, 0);
  assert.equal(
    Object.hasOwn(comparison, "best"),
    false,
    "no best alternative is returned",
  );
});

test("design study requires explicit coverage of every requirement", () => {
  expectInvalid(
    () =>
      createDesignStudy(
        study({
          alternatives: [
            alternative("a", [coverage("req-1")]),
            alternative("b", [coverage("req-1"), coverage("req-2")]),
          ],
        }),
      ),
    "designStudy.alternatives[0].coverage",
    "missing requirement coverage",
  );
  expectInvalid(
    () =>
      createDesignStudy(
        study({
          alternatives: [
            alternative("a", [
              coverage("req-1"),
              coverage("req-2"),
              coverage("req-3"),
            ]),
            alternative("b", [coverage("req-1"), coverage("req-2")]),
          ],
        }),
      ),
    "designStudy.alternatives[0].coverage",
    "unknown requirement coverage",
  );
  expectInvalid(
    () =>
      createDesignStudy(
        study({
          alternatives: [
            alternative("a", [
              coverage("req-1"),
              coverage("req-1", "uncovered"),
              coverage("req-2"),
            ]),
            alternative("b", [coverage("req-1"), coverage("req-2")]),
          ],
        }),
      ),
    "designStudy.alternatives[0].coverage[1].requirementId",
    "duplicate coverage",
  );
});

test("coverage claims require evidence while unknown is explicit", () => {
  expectInvalid(
    () =>
      createDesignStudy(
        study({
          alternatives: [
            alternative("a", [
              coverage("req-1", "covered", []),
              coverage("req-2"),
            ]),
            alternative("b", [coverage("req-1"), coverage("req-2")]),
          ],
        }),
      ),
    "designStudy.alternatives[0].coverage[0].evidence",
    "covered without evidence",
  );
  expectInvalid(
    () =>
      createDesignStudy(
        study({
          alternatives: [
            alternative("a", [
              coverage("req-1", "partial", []),
              coverage("req-2"),
            ]),
            alternative("b", [coverage("req-1"), coverage("req-2")]),
          ],
        }),
      ),
    "designStudy.alternatives[0].coverage[0].evidence",
    "partial without evidence",
  );
  const design = createDesignStudy(
    study({
      alternatives: [
        alternative("a", [
          coverage("req-1", "unknown"),
          coverage("req-2"),
        ]),
        alternative("b", [coverage("req-1"), coverage("req-2")]),
      ],
    }),
  );
  assert.equal(
    design.alternatives[0]?.coverage[0]?.status,
    "unknown",
  );
});

test("design study rejects duplicate ids and empty alternatives", () => {
  expectInvalid(
    () =>
      createDesignStudy(
        study({
          requirements: [requirement("req-1"), requirement("req-1")],
        }),
      ),
    "designStudy.requirements[1].id",
    "duplicate requirement",
  );
  expectInvalid(
    () =>
      createDesignStudy(
        study({
          alternatives: [
            alternative("a", [coverage("req-1"), coverage("req-2")]),
            alternative("a", [coverage("req-1"), coverage("req-2")]),
          ],
        }),
      ),
    "designStudy.alternatives[1].id",
    "duplicate alternative",
  );
  expectInvalid(
    () => createDesignStudy(study({ alternatives: [] })),
    "designStudy.alternatives",
    "no alternatives",
  );
});

test("design risks and estimates preserve unknown and evidence semantics", () => {
  const design = createDesignStudy(
    study({
      alternatives: [
        alternative("a", [coverage("req-1"), coverage("req-2")], {
          risks: [
            {
              id: "r1",
              kind: "unknown",
              description: "terrain stability unknown",
              severity: "unknown",
              likelihood: "unknown",
              confidence: { kind: "unknown" },
              evidence: [evidence("risk")],
            },
          ],
          resourceEstimates: [
            {
              id: "e1",
              resource: {
                providerId: "world",
                resourceType: "material",
                resourceId: "planks",
              },
              confidence: { kind: "unknown" },
              evidence: [evidence("estimate")],
            },
          ],
          spatialRefs: [
            {
              providerId: "spatial",
              resourceType: "spatial-projection",
              resourceId: "projection-1",
              revision: "r1",
            },
          ],
          tradeoffs: [
            {
              id: "t1",
              dimension: "cost",
              summary: "more material, fewer steps",
              evidence: [evidence("tradeoff")],
            },
          ],
        }),
        alternative("b", [coverage("req-1"), coverage("req-2")]),
      ],
    }),
  );
  const alternativeA = design.alternatives[0];
  assert.equal(alternativeA?.risks[0]?.severity, "unknown");
  assert.equal(alternativeA?.resourceEstimates[0]?.amount, undefined);
  assert.equal(alternativeA?.spatialRefs[0]?.resourceId, "projection-1");
  const comparison = compareDesignAlternatives(design);
  assert.equal(comparison.alternatives[0]?.riskCount, 1);
  assert.equal(comparison.alternatives[0]?.tradeoffCount, 1);
  assert.equal(comparison.alternatives[0]?.highRiskCount, 0);

  expectInvalid(
    () =>
      createDesignStudy(
        study({
          alternatives: [
            alternative("a", [coverage("req-1"), coverage("req-2")], {
              risks: [
                {
                  id: "r1",
                  kind: "resource",
                  description: "bad",
                  severity: "high",
                  likelihood: "low",
                  confidence: { kind: "certain" } as never,
                },
              ],
            }),
            alternative("b", [coverage("req-1"), coverage("req-2")]),
          ],
        }),
      ),
    "designStudy.alternatives[0].risks[0].confidence.kind",
    "invalid risk confidence",
  );
});

test("design comparison reports unknown and uncovered required ids", () => {
  const design = createDesignStudy(
    study({
      requirements: [requirement("req-1"), requirement("req-2")],
      alternatives: [
        alternative("a", [
          coverage("req-1", "unknown"),
          coverage("req-2", "uncovered"),
        ]),
        alternative("b", [coverage("req-1"), coverage("req-2")]),
      ],
    }),
  );
  const comparison = compareDesignAlternatives(design);
  assert.deepEqual(comparison.alternatives[0]?.unknownRequiredIds, ["req-1"]);
  assert.deepEqual(comparison.alternatives[0]?.uncoveredRequiredIds, ["req-2"]);
});

test("design optional fields preserve notes, mitigation, amounts and constraints", () => {
  const design = createDesignStudy(
    study({
      evidence: [evidence("study")],
      requirements: [
        {
          ...requirement("req-1"),
          evidence: [evidence("requirement")],
        },
        requirement("req-2", "preferred"),
      ],
      alternatives: [
        alternative("a", [
          {
            ...coverage("req-1"),
            note: "fully covered",
          },
          coverage("req-2", "unknown"),
        ], {
          evidence: [evidence("alternative")],
          constraints: [
            {
              id: "ac1",
              kind: "spatial",
              status: "unknown",
              description: "site unknown",
              evidence: [],
            },
          ],
          risks: [
            {
              id: "r1",
              kind: "resource",
              description: "material shortage",
              severity: "medium",
              likelihood: "low",
              mitigation: "collect extra material",
              confidence: { kind: "numeric", value: 0.4 },
              evidence: [evidence("risk")],
            },
          ],
          resourceEstimates: [
            {
              id: "e1",
              resource: {
                providerId: "world",
                resourceType: "material",
                resourceId: "planks",
              },
              amount: { value: 10, unit: "planks" },
              confidence: { kind: "numeric", value: 0.6 },
              evidence: [evidence("estimate")],
            },
          ],
          tradeoffs: [
            {
              id: "t1",
              dimension: "cost",
              summary: "more material",
              evidence: [evidence("tradeoff")],
            },
          ],
        }),
        alternative("b", [coverage("req-1"), coverage("req-2")]),
      ],
    }),
  );
  const alternativeA = design.alternatives[0];
  assert.equal(alternativeA?.coverage[0]?.note, "fully covered");
  assert.equal(alternativeA?.constraints[0]?.status, "unknown");
  assert.equal(alternativeA?.risks[0]?.mitigation, "collect extra material");
  assert.equal(alternativeA?.resourceEstimates[0]?.amount?.value, 10);
  assert.equal(design.requirements[0]?.evidence?.length, 1);
  assert.equal(design.evidence.length, 1);
});

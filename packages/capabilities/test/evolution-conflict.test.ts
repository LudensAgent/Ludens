import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludens/capabilities/contracts";
import {
  analyzeSkillConflicts,
  buildConflictRegressionScenarios,
  type SkillInteractionObservation,
} from "@ludens/capabilities/evolution";
import { RegistryError } from "@ludens/capabilities/registry";

import {
  baseDefinition,
  baseRef,
  derivedDefinition,
  irDocument,
  readerOf,
  refOf,
} from "./evolution-helpers.ts";

const travel = derivedDefinition({ skillId: "travel" });
const travelRef = refOf(travel);
const evacuate = derivedDefinition({
  skillId: "evacuate",
  description: travel.description,
  content: irDocument(),
});
const evacuateRef = refOf(evacuate);
const explore = derivedDefinition({
  skillId: "explore",
  description: "Explore an unknown area.",
});
const exploreRef = refOf(explore);
const reader = readerOf([
  { ref: baseRef, definition: baseDefinition },
  { ref: travelRef, definition: travel },
  { ref: evacuateRef, definition: evacuate },
  { ref: exploreRef, definition: explore },
]);

function oscillation(
  overrides: Partial<SkillInteractionObservation> = {},
): SkillInteractionObservation {
  return {
    signal: "execution_oscillation",
    subjects: [travelRef, evacuateRef],
    executionIds: ["e1", "e2", "e3", "e4"],
    evidenceRefs: ["report:e1", "report:e2", "report:e3", "report:e4"],
    goalRef: "goal:1",
    environmentRevision: "env-1",
    gameVersion: { scheme: "fixture-build", value: "r1" },
    sequence: [
      { ref: travelRef, executionId: "e1", observedAt: 1 },
      { ref: evacuateRef, executionId: "e2", observedAt: 2 },
      { ref: travelRef, executionId: "e3", observedAt: 3 },
      { ref: evacuateRef, executionId: "e4", observedAt: 4 },
    ],
    description: "travel and evacuate alternated four times on one goal",
    ...overrides,
  };
}

test("identical contracts and procedure are reported as static duplicate capability", async () => {
  const analysis = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
  });

  assert.equal(analysis.report.completeness, "complete");
  const duplicate = analysis.report.findings.find(
    (finding) => finding.type === "duplicate_capability",
  );
  assert.ok(duplicate, "expected duplicate_capability");
  assert.equal(duplicate.confidence, "static");
  assert.equal(duplicate.severity, "informational");
  assert.deepEqual(duplicate.subjects, [travelRef, evacuateRef]);

  const suggestions = analysis.suggestions.map((entry) => entry.kind);
  assert.ok(suggestions.includes("merge"));
  assert.ok(suggestions.includes("keep_separate"));
});

test("declared applicability overlap is inferred, never observed", async () => {
  const analysis = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    declared: [
      {
        ref: travelRef,
        behavior: { applicability: ["route is blocked", "destination known"] },
      },
      {
        ref: evacuateRef,
        behavior: { applicability: ["route is blocked", "danger nearby"] },
      },
    ],
  });

  const overlap = analysis.report.findings.find(
    (finding) => finding.type === "trigger_overlap",
  );
  assert.ok(overlap, "expected trigger_overlap");
  assert.equal(overlap.confidence, "inferred");
  assert.ok(
    overlap.description.includes("declared"),
    "the finding must say the overlap came from declared hints",
  );
});

test("hard constraints on the same key are reported as an inferred constraint conflict", async () => {
  const analysis = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    declared: [
      {
        ref: travelRef,
        behavior: {
          constraints: [
            { key: "material.support", value: "preserve", hardness: "hard" },
          ],
        },
      },
      {
        ref: evacuateRef,
        behavior: {
          constraints: [
            { key: "material.support", value: "consume", hardness: "hard" },
          ],
        },
      },
    ],
  });

  const conflict = analysis.report.findings.find(
    (finding) => finding.type === "constraint_conflict",
  );
  assert.ok(conflict, "expected constraint_conflict");
  assert.equal(conflict.confidence, "inferred");
  assert.equal(conflict.severity, "material");
});

test("the same dependency id at different content hashes is a static dependency conflict", async () => {
  const otherBaseDefinition = {
    ...baseDefinition,
    description: "Move to a block with a different implementation.",
  };
  const otherBaseRef = refOf(otherBaseDefinition);
  assert.notEqual(otherBaseRef.contentHash, baseRef.contentHash);
  const otherTravel = derivedDefinition({
    skillId: "travel-alt",
    dependencyRefs: [baseRef],
  });
  const otherEvacuate = derivedDefinition({
    skillId: "evacuate-alt",
    dependencyRefs: [otherBaseRef],
  });
  const localReader = readerOf([
    { ref: baseRef, definition: baseDefinition },
    { ref: otherBaseRef, definition: otherBaseDefinition },
    { ref: refOf(otherTravel), definition: otherTravel },
    { ref: refOf(otherEvacuate), definition: otherEvacuate },
  ]);

  const analysis = await analyzeSkillConflicts(localReader, {
    subjects: [refOf(otherTravel), refOf(otherEvacuate)],
  });

  const conflict = analysis.report.findings.find(
    (finding) => finding.type === "dependency_conflict",
  );
  assert.ok(conflict, "expected dependency_conflict");
  assert.equal(conflict.confidence, "static");
});

test("a repeated A/B/A/B sequence with one goal is observed procedure conflict", async () => {
  const analysis = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    interactions: [oscillation()],
  });

  const conflict = analysis.report.findings.find(
    (finding) => finding.type === "procedure_conflict",
  );
  assert.ok(conflict, "expected procedure_conflict");
  assert.equal(conflict.confidence, "observed");
  assert.equal(conflict.severity, "material");
  assert.deepEqual(conflict.evidenceRefs, [
    "report:e1",
    "report:e2",
    "report:e3",
    "report:e4",
  ]);
  assert.equal(analysis.report.completeness, "complete");
  assert.ok(analysis.report.signals.includes("execution_oscillation"));

  const scenarios = buildConflictRegressionScenarios(analysis.report);
  assert.ok(scenarios.length > 0);
  assert.ok(scenarios.some((scenario) => scenario.id.endsWith(":overlap")));
  assert.ok(scenarios.some((scenario) => scenario.id.endsWith(":neither")));
  assert.ok(
    scenarios.some(
      (scenario) => scenario.expectation === "should_not_apply",
    ),
  );
});

test("a single alternation or missing goal identity is not an observed conflict", async () => {
  const cases: readonly {
    readonly caseId: string;
    readonly observation: SkillInteractionObservation;
  }[] = [
    {
      caseId: "single alternation",
      observation: oscillation({
        executionIds: ["e1", "e2"],
        evidenceRefs: ["report:e1", "report:e2"],
        sequence: [
          { ref: travelRef, executionId: "e1", observedAt: 1 },
          { ref: evacuateRef, executionId: "e2", observedAt: 2 },
        ],
      }),
    },
    {
      caseId: "missing goal identity",
      observation: oscillation({ goalRef: undefined }),
    },
    {
      caseId: "missing evidence",
      observation: oscillation({ evidenceRefs: [] }),
    },
  ];

  for (const { caseId, observation } of cases) {
    const analysis = await analyzeSkillConflicts(reader, {
      subjects: [travelRef, evacuateRef],
      interactions: [observation],
    });
    assert.equal(
      analysis.report.findings.some(
        (finding) => finding.confidence === "observed",
      ),
      false,
      `${caseId}: no observed finding`,
    );
    assert.equal(
      analysis.report.completeness,
      "partial",
      `${caseId}: completeness`,
    );
  }
});

test("selection overlap alone is evidence, not a conflict finding", async () => {
  const analysis = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, exploreRef],
    interactions: [
      {
        signal: "selection_overlap",
        subjects: [travelRef, exploreRef],
        executionIds: ["e1"],
        evidenceRefs: ["report:e1"],
        goalRef: "goal:1",
        description: "both were considered for the same goal",
      },
    ],
  });

  assert.deepEqual(analysis.report.findings, []);
  assert.equal(analysis.report.completeness, "complete");
  assert.ok(analysis.report.signals.includes("selection_overlap"));
});

test("effect undo without effect provenance is not attributed to a Skill", async () => {
  const analysis = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    interactions: [
      {
        signal: "effect_undo",
        subjects: [travelRef, evacuateRef],
        executionIds: ["e1", "e2"],
        evidenceRefs: [],
        goalRef: "goal:1",
        description: "a block was placed then removed",
      },
    ],
  });

  assert.equal(
    analysis.report.findings.some(
      (finding) => finding.confidence === "observed",
    ),
    false,
  );
  assert.equal(analysis.report.completeness, "partial");
});

test("report identity is content-derived and analysis is bounded", async () => {
  const input = {
    subjects: [travelRef, evacuateRef] as const,
    interactions: [oscillation()],
  };
  const first = await analyzeSkillConflicts(reader, input);
  const second = await analyzeSkillConflicts(reader, input);
  assert.equal(first.report.reportId, second.report.reportId);
  assert.match(first.report.reportId, /^sha256:[0-9a-f]{64}$/);

  const cases: readonly {
    readonly caseId: string;
    readonly run: () => Promise<unknown>;
  }[] = [
    {
      caseId: "single subject",
      run: () =>
        analyzeSkillConflicts(reader, {
          subjects: [travelRef],
        }),
    },
    {
      caseId: "subject limit",
      run: () =>
        analyzeSkillConflicts(reader, {
          subjects: [travelRef, evacuateRef],
          limits: { maxSubjects: 1 },
        }),
    },
    {
      caseId: "duplicate subject",
      run: () =>
        analyzeSkillConflicts(reader, {
          subjects: [travelRef, travelRef],
        }),
    },
    {
      caseId: "mixed namespace",
      run: () =>
        analyzeSkillConflicts(reader, {
          subjects: [
            travelRef,
            {
              ...evacuateRef,
              namespace: "other.game",
            },
          ],
        }),
    },
    {
      caseId: "interaction limit",
      run: () =>
        analyzeSkillConflicts(reader, {
          subjects: [travelRef, evacuateRef],
          interactions: [oscillation(), oscillation()],
          limits: { maxInteractions: 1 },
        }),
    },
    {
      caseId: "unknown interaction ref",
      run: () =>
        analyzeSkillConflicts(reader, {
          subjects: [travelRef, evacuateRef],
          interactions: [
            oscillation({
              subjects: [travelRef, { ...evacuateRef, skillId: "unknown" }],
            }),
          ],
        }),
    },
  ];

  for (const { caseId, run } of cases) {
    await assert.rejects(
      run,
      (error: unknown) => {
        assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
        assert.equal(error.code, "invalid_input", `${caseId}: code`);
        return true;
      },
      caseId,
    );
  }
});

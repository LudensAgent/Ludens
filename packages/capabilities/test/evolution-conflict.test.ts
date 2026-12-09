import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  analyzeSkillConflicts,
  buildConflictRegressionScenarios,
  type SkillInteractionObservation,
} from "@ludensagent/capabilities/evolution";
import { RegistryError } from "@ludensagent/capabilities/registry";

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

test("report identity includes observation context and splits different environments", async () => {
  const first = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    interactions: [
      oscillation({
        environmentRevision: "env-1",
        executionIds: ["e1", "e2", "e3", "e4"],
      }),
    ],
  });
  const second = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    interactions: [
      oscillation({
        environmentRevision: "env-2",
        executionIds: ["e1", "e2", "e3", "e4"],
      }),
    ],
  });
  assert.notEqual(first.report.reportId, second.report.reportId);
  assert.equal(first.report.scope.environmentRevision, "env-1");
  assert.equal(second.report.scope.environmentRevision, "env-2");
  assert.equal(first.report.contexts[0]?.environmentRevision, "env-1");
  assert.deepEqual(first.report.contexts[0]?.executionIds, [
    "e1",
    "e2",
    "e3",
    "e4",
  ]);
  assert.equal(first.report.contexts[0]?.sequence.length, 4);

  const withScenario = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    scenarioRef: "scenario-1",
    interactions: [
      oscillation({
        scenarioRef: "scenario-1",
        environmentRevision: "env-1",
      }),
    ],
  });
  assert.equal(withScenario.report.scope.scenarioRef, "scenario-1");
  assert.equal(
    withScenario.report.contexts[0]?.scenarioRef,
    "scenario-1",
  );

  const differentEvidence = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    interactions: [
      oscillation({
        environmentRevision: "env-1",
        executionIds: ["e1", "e2", "e3", "e4"],
        evidenceRefs: ["a1", "a2", "a3", "a4"],
      }),
    ],
  });
  assert.notEqual(first.report.reportId, differentEvidence.report.reportId);

  const differentExecutions = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    interactions: [
      oscillation({
        environmentRevision: "env-1",
        executionIds: ["x1", "x2", "x3", "x4"],
        sequence: [
          { ref: travelRef, executionId: "x1", observedAt: 1 },
          { ref: evacuateRef, executionId: "x2", observedAt: 2 },
          { ref: travelRef, executionId: "x3", observedAt: 3 },
          { ref: evacuateRef, executionId: "x4", observedAt: 4 },
        ],
      }),
    ],
  });
  assert.notEqual(first.report.reportId, differentExecutions.report.reportId);
  assert.deepEqual(
    differentExecutions.report.contexts[0]?.sequence.map(
      (entry) => entry.executionId,
    ),
    ["x1", "x2", "x3", "x4"],
  );
});

test("one report refuses observations from different environments or goals", async () => {
  const cases: readonly {
    readonly caseId: string;
    readonly interactions: readonly SkillInteractionObservation[];
  }[] = [
    {
      caseId: "different environments",
      interactions: [
        oscillation({ environmentRevision: "env-1" }),
        oscillation({
          signal: "selection_overlap",
          environmentRevision: "env-2",
          executionIds: ["x1"],
          evidenceRefs: ["report:x1"],
          sequence: [],
        }),
      ],
    },
    {
      caseId: "different game versions",
      interactions: [
        oscillation({ gameVersion: { scheme: "fixture-build", value: "r1" } }),
        oscillation({
          signal: "selection_overlap",
          gameVersion: { scheme: "fixture-build", value: "r2" },
          executionIds: ["x1"],
          evidenceRefs: ["report:x1"],
          sequence: [],
        }),
      ],
    },
    {
      caseId: "colliding game version keys",
      interactions: [
        oscillation({ gameVersion: { scheme: "x", value: "y=z" } }),
        oscillation({
          signal: "selection_overlap",
          gameVersion: { scheme: "x=y", value: "z" },
          executionIds: ["x1"],
          evidenceRefs: ["report:x1"],
          sequence: [],
        }),
      ],
    },
    {
      caseId: "different goals",
      interactions: [
        oscillation({ goalRef: "goal-1" }),
        oscillation({
          signal: "selection_overlap",
          goalRef: "goal-2",
          executionIds: ["x1"],
          evidenceRefs: ["report:x1"],
          sequence: [],
        }),
      ],
    },
  ];
  for (const { caseId, interactions } of cases) {
    await assert.rejects(
      () =>
        analyzeSkillConflicts(reader, {
          subjects: [travelRef, evacuateRef],
          interactions,
        }),
      (error: unknown) => {
        assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
        assert.equal(error.code, "invalid_input", `${caseId}: code`);
        return true;
      },
      caseId,
    );
  }
});

test("partial observation context is rejected unless an explicit global scope inherits it", async () => {
  const partialCases: readonly {
    readonly caseId: string;
    readonly first: Partial<SkillInteractionObservation>;
    readonly second: Partial<SkillInteractionObservation>;
  }[] = [
    {
      caseId: "goal",
      first: { goalRef: "goal-1" },
      second: { goalRef: undefined, signal: "selection_overlap" },
    },
    {
      caseId: "scenario",
      first: { scenarioRef: "scenario-1" },
      second: { scenarioRef: undefined, signal: "selection_overlap" },
    },
    {
      caseId: "environment",
      first: { environmentRevision: "env-1" },
      second: { environmentRevision: undefined, signal: "selection_overlap" },
    },
    {
      caseId: "game version",
      first: { gameVersion: { scheme: "fixture-build", value: "r1" } },
      second: {
        gameVersion: undefined,
        signal: "selection_overlap",
      },
    },
  ];
  for (const { caseId, first, second } of partialCases) {
    await assert.rejects(
      () =>
        analyzeSkillConflicts(reader, {
          subjects: [travelRef, evacuateRef],
          interactions: [
            oscillation({ ...first, sequence: [] }),
            oscillation({
              ...second,
              executionIds: ["x1"],
              evidenceRefs: ["report:x1"],
              sequence: [],
            }),
          ],
        }),
      (error: unknown) => {
        assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
        assert.equal(error.code, "invalid_input", `${caseId}: code`);
        return true;
      },
      caseId,
    );
  }

  const inherited = await analyzeSkillConflicts(reader, {
    subjects: [travelRef, evacuateRef],
    environmentRevision: "env-1",
    interactions: [
      oscillation({ environmentRevision: "env-1", sequence: [] }),
      oscillation({
        environmentRevision: undefined,
        signal: "selection_overlap",
        executionIds: ["x1"],
        evidenceRefs: ["report:x1"],
        sequence: [],
      }),
    ],
  });
  assert.equal(inherited.report.scope.environmentRevision, "env-1");
});

test("sequence entries must reference observation subjects", async () => {
  await assert.rejects(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [travelRef, evacuateRef],
        interactions: [
          oscillation({
            sequence: [
              { ref: travelRef, executionId: "e1", observedAt: 1 },
              { ref: baseRef, executionId: "e2", observedAt: 2 },
              { ref: travelRef, executionId: "e3", observedAt: 3 },
              { ref: evacuateRef, executionId: "e4", observedAt: 4 },
            ],
          }),
        ],
      }),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  analyzeSkillConflicts,
  buildConflictRegressionScenarios,
  irLiteralOutputsOfDefinition,
  irOutputKeysOfDefinition,
  assessPublishFacts,
  assessSourceRetirement,
  buildSkillBehaviorProfile,
  compareSkills,
  createDerivedCandidate,
  mapTrialEvidence,
  readHistoricalDefinition,
  readSkillBehaviorProfiles,
  recordCandidateValidation,
} from "@ludensagent/capabilities/evolution";
import {
  createSkillRegistry,
  RegistryError,
  type RegistryContext,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

import {
  baseDefinition,
  baseRef,
  derivedDefinition,
  readerOf,
  refOf,
  viewOf,
} from "./evolution-helpers.ts";

const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
  ],
};

const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "fixture",
  permissions: ["registry.read", "registry.base.register"],
  providerId: "provider-1",
};

function expectInvalid(action: () => unknown, caseId: string): void {
  assert.throws(
    action,
    (error: unknown) => {
      assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
      assert.equal(error.code, "invalid_input", `${caseId}: code`);
      return true;
    },
    caseId,
  );
}

async function expectInvalidAsync(
  action: () => Promise<unknown>,
  caseId: string,
): Promise<void> {
  await assert.rejects(
    action,
    (error: unknown) => {
      assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
      assert.equal(error.code, "invalid_input", `${caseId}: code`);
      return true;
    },
    caseId,
  );
}

const first = derivedDefinition({ skillId: "first" });
const second = derivedDefinition({
  skillId: "second",
  description: "A different purpose.",
});
const firstRef = refOf(first);
const secondRef = refOf(second);
const reader = readerOf([
  { ref: baseRef, definition: baseDefinition },
  { ref: firstRef, definition: first },
  { ref: secondRef, definition: second },
]);

test("profile projection rejects malformed declared hints and limits", () => {
  const view = viewOf(first);
  const cases: readonly {
    readonly caseId: string;
    readonly run: () => unknown;
  }[] = [
    {
      caseId: "duplicate text",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          declared: { applicability: ["same", "same"] },
        }),
    },
    {
      caseId: "too many constraints",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          declared: {
            constraints: Array.from({ length: 33 }, (_, index) => ({
              key: `k${index}`,
              value: "v",
              hardness: "hard" as const,
            })),
          },
        }),
    },
    {
      caseId: "oversized constraint key",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          declared: {
            constraints: [{ key: "k".repeat(513), value: "v", hardness: "hard" }],
          },
        }),
    },
    {
      caseId: "duplicate constraint key",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          declared: {
            constraints: [
              { key: "k", value: "a", hardness: "hard" },
              { key: "k", value: "b", hardness: "preference" },
            ],
          },
        }),
    },
    {
      caseId: "oversized constraint value",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          declared: {
            constraints: [{ key: "k", value: "v".repeat(513), hardness: "hard" }],
          },
        }),
    },
    {
      caseId: "non-object declared",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          declared: "blocked" as never,
        }),
    },
    {
      caseId: "non-object input",
      run: () => buildSkillBehaviorProfile(null as never),
    },
    {
      caseId: "malformed candidate evidence",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          candidateEvidence: {
            candidateRevision: "x" as never,
            validationRecordIds: "ab" as never,
            trialRecordIds: 7 as never,
          },
        }),
    },
    {
      caseId: "non-object limits",
      run: () =>
        buildSkillBehaviorProfile({ view, ref: firstRef, limits: "x" as never }),
    },
    {
      caseId: "zero limit",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          limits: { maxSubjects: 0 },
        }),
    },
    {
      caseId: "non-integer limit",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          limits: { maxTextLength: 1.5 },
        }),
    },
    {
      caseId: "unknown limit",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          limits: { implausible: 1 } as never,
        }),
    },
    {
      caseId: "above trusted maximum",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          limits: { maxSubjects: 1_000 },
        }),
    },
    {
      caseId: "zero candidate revision",
      run: () =>
        buildSkillBehaviorProfile({
          view,
          ref: firstRef,
          candidateEvidence: {
            candidateRevision: 0,
            validationRecordIds: [],
            trialRecordIds: [],
          },
        }),
    },
  ];

  for (const { caseId, run } of cases) {
    expectInvalid(run, caseId);
  }
});

test("reading profiles rejects foreign declarations and malformed evidence hints", async () => {
  const cases: readonly {
    readonly caseId: string;
    readonly run: () => Promise<unknown>;
  }[] = [
    {
      caseId: "declared ref not a subject",
      run: () =>
        readSkillBehaviorProfiles(reader, {
          refs: [firstRef],
          declared: [{ ref: secondRef, behavior: {} }],
        }),
    },
    {
      caseId: "duplicate declared ref",
      run: () =>
        readSkillBehaviorProfiles(reader, {
          refs: [firstRef],
          declared: [
            { ref: firstRef, behavior: {} },
            { ref: firstRef, behavior: {} },
          ],
        }),
    },
    {
      caseId: "non-object declared entry",
      run: () =>
        readSkillBehaviorProfiles(reader, {
          refs: [firstRef],
          declared: ["x"] as never,
        }),
    },
    {
      caseId: "non-object candidate evidence",
      run: () =>
        readSkillBehaviorProfiles(reader, {
          refs: [firstRef],
          candidateEvidence: "x" as never,
        }),
    },
    {
      caseId: "foreign candidate evidence key",
      run: () =>
        readSkillBehaviorProfiles(reader, {
          refs: [firstRef],
          candidateEvidence: [
            {
              ref: secondRef,
              evidence: {
                candidateRevision: 1,
                validationRecordIds: [],
                trialRecordIds: [],
              },
            },
          ],
        }),
    },
    {
      caseId: "non-object input",
      run: () => readSkillBehaviorProfiles(reader, null as never),
    },
  ];

  for (const { caseId, run } of cases) {
    await expectInvalidAsync(run, caseId);
  }
});

test("conflict analysis rejects malformed observations at the boundary", async () => {
  const baseObservation = {
    signal: "execution_oscillation",
    subjects: [firstRef, secondRef],
    executionIds: ["e1", "e2"],
    evidenceRefs: ["report:e1"],
    description: "oscillation",
  };
  const cases: readonly {
    readonly caseId: string;
    readonly observation: Record<string, unknown>;
  }[] = [
    { caseId: "unknown signal", observation: { ...baseObservation, signal: "war" } },
    {
      caseId: "non-string execution id",
      observation: { ...baseObservation, executionIds: [1] },
    },
    {
      caseId: "too many evidence refs",
      observation: {
        ...baseObservation,
        evidenceRefs: Array.from({ length: 33 }, (_, i) => `e${i}`),
      },
    },
    {
      caseId: "bad game version",
      observation: { ...baseObservation, gameVersion: "r1" },
    },
    {
      caseId: "empty execution ids",
      observation: { ...baseObservation, executionIds: [] },
    },
    {
      caseId: "sequence execution outside declared ids",
      observation: {
        ...baseObservation,
        executionIds: ["e1"],
        sequence: [
          { ref: firstRef, executionId: "e1", observedAt: 1 },
          { ref: secondRef, executionId: "e2", observedAt: 2 },
        ],
      },
    },
    {
      caseId: "unknown observation field",
      observation: { ...baseObservation, autoRun: true },
    },
    {
      caseId: "sequence out of order",
      observation: {
        ...baseObservation,
        sequence: [
          { ref: firstRef, executionId: "e1", observedAt: 2 },
          { ref: secondRef, executionId: "e2", observedAt: 1 },
        ],
      },
    },
    {
      caseId: "duplicate sequence execution",
      observation: {
        ...baseObservation,
        sequence: [
          { ref: firstRef, executionId: "e1", observedAt: 1 },
          { ref: secondRef, executionId: "e1", observedAt: 2 },
        ],
      },
    },
    {
      caseId: "negative observed time",
      observation: {
        ...baseObservation,
        sequence: [
          { ref: firstRef, executionId: "e1", observedAt: -1 },
        ],
      },
    },
    {
      caseId: "unknown sequence field",
      observation: {
        ...baseObservation,
        sequence: [
          { ref: firstRef, executionId: "e1", observedAt: 1, extra: true },
        ],
      },
    },
    {
      caseId: "blank description",
      observation: { ...baseObservation, description: " " },
    },
    {
      caseId: "blank execution id",
      observation: { ...baseObservation, executionIds: [" "] },
    },
    {
      caseId: "duplicate execution id",
      observation: { ...baseObservation, executionIds: ["e1", "e1"] },
    },
    {
      caseId: "duplicate evidence ref",
      observation: { ...baseObservation, evidenceRefs: ["r1", "r1"] },
    },
    {
      caseId: "oversized scenario ref",
      observation: {
        ...baseObservation,
        scenarioRef: "scenario-too-long",
      },
    },
    {
      caseId: "oversized goal ref",
      observation: { ...baseObservation, goalRef: "goal-too-long" },
    },
    {
      caseId: "oversized environment revision",
      observation: {
        ...baseObservation,
        environmentRevision: "env-too-long",
      },
    },
  ];

  for (const { caseId, observation } of cases) {
    await expectInvalidAsync(
      () =>
        analyzeSkillConflicts(reader, {
          subjects: [firstRef, secondRef],
          interactions: [observation as never],
          ...(caseId.startsWith("oversized ")
            ? {
                limits: { maxTextLength: 4 },
                interactions: [
                  {
                    ...observation,
                    executionIds: ["e1"],
                    evidenceRefs: [],
                  } as never,
                ],
              }
            : {}),
        }),
      caseId,
    );
  }

  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef],
        interactions: [{ ...baseObservation } as never],
      }),
    "observation references a subject that was not selected",
  );
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef, secondRef],
        interactions: [
          {
            ...baseObservation,
            executionIds: ["e1"],
            evidenceRefs: ["report:e1"],
          } as never,
          {
            ...baseObservation,
            signal: "selection_overlap",
            executionIds: ["e9"],
            evidenceRefs: ["report:e9"],
          } as never,
        ],
        limits: { maxInteractions: 1 },
      }),
    "too many interactions",
  );
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef, secondRef],
        gameVersion: { scheme: "fixture-build", value: "r1" },
        interactions: [
          {
            ...baseObservation,
            gameVersion: { scheme: "other-build", value: "r9" },
            executionIds: ["e1"],
            evidenceRefs: ["report:e1"],
          } as never,
        ],
      }),
    "observation gameVersion mismatch",
  );
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef, secondRef],
        environmentRevision: "env-1",
        interactions: [
          {
            ...baseObservation,
            environmentRevision: "env-2",
            executionIds: ["e1"],
            evidenceRefs: ["report:e1"],
          } as never,
        ],
      }),
    "observation environment mismatch",
  );
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef, secondRef],
        scenarioRef: "scenario-1",
        interactions: [
          {
            ...baseObservation,
            scenarioRef: "scenario-2",
            executionIds: ["e1"],
            evidenceRefs: ["report:e1"],
          } as never,
        ],
      }),
    "observation scenario mismatch",
  );
});

test("comparison reports missing and foreign evidence instead of trusting ids", async () => {
  const nullReader = { getEvidenceRecord: async () => null };
  const missing = await compareSkills(reader, nullReader, {
    subjects: [
      { ref: firstRef, validationRecordIds: ["validation:missing"] },
      { ref: secondRef, trialRecordIds: ["trial:missing"] },
    ],
  });
  assert.ok(
    missing.unverified.includes("validation_record_missing:validation:missing"),
  );
  assert.ok(missing.unverified.includes("trial_record_missing:trial:missing"));

  const wrongKind = await compareSkills(
    reader,
    {
      getEvidenceRecord: async () => ({
        usageId: "usage:1",
        ref: firstRef,
        releaseId: "release:1",
        executionId: "execution:1",
        summary: "usage",
        recordedBy: "actor",
        source: "fixture",
        recordedAt: "2026-11-17T00:00:00.000Z",
        mutationId: "m-usage",
      }),
    },
    {
      subjects: [
        { ref: firstRef, validationRecordIds: ["validation:1"] },
        { ref: secondRef },
      ],
    },
  );
  assert.ok(
    wrongKind.unverified.includes(
      "validation_record_kind_mismatch:validation:1",
    ),
  );
});

test("derivation rejects malformed lineage inputs and mismatched historical reads", async () => {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
  });
  await registry.open();
  await registry.registerBase(
    {
      definition: baseDefinition,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: {
        implementationId: "fixture.move",
        implementationVersion: "1",
        bindingKey: "fixture.binding",
      },
      mutationId: "m-base",
      expectedRevision: 0,
    },
    providerContext,
  );

  const cases: readonly {
    readonly caseId: string;
    readonly run: () => Promise<unknown>;
  }[] = [
    {
      caseId: "null request",
      run: () =>
        createDerivedCandidate(registry, null as never, agentContext),
    },
    {
      caseId: "non-object definition",
      run: () =>
        createDerivedCandidate(
          registry,
          {
            definition: "x" as never,
            changeSummary: "s",
            mutationId: "m",
            expectedRevision: 0,
          },
          agentContext,
        ),
    },
    {
      caseId: "missing lineage",
      run: () =>
        createDerivedCandidate(
          registry,
          {
            definition: {
              ...derivedDefinition(),
              lineage: undefined,
            } as never,
            changeSummary: "s",
            mutationId: "m-no-lineage",
            expectedRevision: 0,
          },
          agentContext,
        ),
    },
    {
      caseId: "null lineage",
      run: () =>
        createDerivedCandidate(
          registry,
          {
            definition: {
              ...derivedDefinition(),
              lineage: null,
            } as never,
            changeSummary: "s",
            mutationId: "m-null-lineage",
            expectedRevision: 0,
          },
          agentContext,
        ),
    },
    {
      caseId: "adapted-from without one source",
      run: () =>
        createDerivedCandidate(
          registry,
          {
            definition: derivedDefinition({
              lineage: { relation: "adapted-from", sources: [] },
            }),
            changeSummary: "s",
            mutationId: "m-adapted-empty",
            expectedRevision: 0,
          },
          agentContext,
        ),
    },
    {
      caseId: "adapted-from with two sources",
      run: () =>
        createDerivedCandidate(
          registry,
          {
            definition: derivedDefinition({
              lineage: {
                relation: "adapted-from",
                sources: [baseRef, baseRef],
              },
            }),
            changeSummary: "s",
            mutationId: "m-adapted-two",
            expectedRevision: 0,
          },
          agentContext,
        ),
    },
    {
      caseId: "duplicate lineage sources",
      run: () =>
        createDerivedCandidate(
          registry,
          {
            definition: derivedDefinition({
              lineage: {
                relation: "combined-from",
                sources: [baseRef, baseRef],
              },
            }),
            changeSummary: "s",
            mutationId: "m-duplicate",
            expectedRevision: 0,
          },
          agentContext,
        ),
    },
  ];
  for (const { caseId, run } of cases) {
    await expectInvalidAsync(run, caseId);
  }

  const adapted = derivedDefinition({
    skillId: "adapted",
    lineage: { relation: "adapted-from", sources: [baseRef] },
  });
  const adaptedCreated = await createDerivedCandidate(
    registry,
    {
      definition: adapted,
      changeSummary: "adapted branch",
      mutationId: "m-adapted",
      expectedRevision: 0,
      declaredContentHash: refOf(adapted).contentHash,
    },
    agentContext,
  );
  assert.equal(adaptedCreated.outcome.ref.skillId, "adapted");

  await expectInvalidAsync(
    () =>
      readHistoricalDefinition(
        {
          getExact: async () => ({ definition: viewOf(second).definition }),
        },
        firstRef,
      ),
    "reader returns a different exact definition",
  );
});

test("trial evidence rejects malformed facts and verify contracts", () => {
  const verification = {
    outputSchema: {
      type: "object",
      fields: { reached: { type: "boolean" } },
      additional: false,
    },
    requiredOutputKeys: ["reached"],
    expectedLiterals: { reached: true },
  };
  const valid = {
    executionId: "e1",
    root: firstRef,
    status: "completed",
    completeness: "complete",
    output: { reached: true },
    evidenceRefs: ["report:e1"],
    gameVersion: { scheme: "fixture-build", value: "r1" },
    environmentRevision: "env-1",
    callStatuses: ["completed"],
  };
  const cases: readonly {
    readonly caseId: string;
    readonly fact: unknown;
    readonly expectation: unknown;
  }[] = [
    { caseId: "null fact", fact: null, expectation: verification },
    {
      caseId: "unknown status",
      fact: { ...valid, status: "paused" },
      expectation: verification,
    },
    {
      caseId: "unknown completeness",
      fact: { ...valid, completeness: "plenty" },
      expectation: verification,
    },
    {
      caseId: "too many refs",
      fact: {
        ...valid,
        evidenceRefs: Array.from({ length: 33 }, (_, i) => `r${i}`),
      },
      expectation: verification,
    },
    {
      caseId: "bad game version",
      fact: { ...valid, gameVersion: null },
      expectation: verification,
    },
    {
      caseId: "unknown field",
      fact: { ...valid, confident: true },
      expectation: verification,
    },
    {
      caseId: "unknown verification field",
      fact: valid,
      expectation: { ...verification, autoApply: true },
    },
    {
      caseId: "malformed output schema",
      fact: valid,
      expectation: {
        outputSchema: { type: "bogus" },
        requiredOutputKeys: [],
        expectedLiterals: {},
      },
    },
    {
      caseId: "non-json expected literal",
      fact: valid,
      expectation: {
        ...verification,
        expectedLiterals: { reached: () => 1 },
      },
    },
    {
      caseId: "duplicate required key",
      fact: valid,
      expectation: {
        outputSchema: { type: "object", fields: {}, additional: true },
        requiredOutputKeys: ["reached", "reached"],
        expectedLiterals: {},
      },
    },
  ];
  for (const { caseId, fact, expectation } of cases) {
    expectInvalid(() => mapTrialEvidence(fact, expectation), caseId);
  }
  const cancelledCall = mapTrialEvidence(
    { ...valid, callStatuses: ["completed", "cancelled"] },
    verification,
  );
  assert.equal(cancelledCall.outcome, "inconclusive");
  assert.ok(cancelledCall.blockers.includes("call_cancelled"));

  const badValue = mapTrialEvidence(
    { ...valid, output: { reached: () => 1 } },
    verification,
  );
  assert.equal(badValue.outcome, "failed");
  assert.ok(badValue.blockers.includes("output_contract_mismatch"));

  const noLiteral = mapTrialEvidence(
    { ...valid, output: { reached: true } },
    { ...verification, expectedLiterals: {} },
  );
  assert.equal(noLiteral.outcome, "inconclusive");
  assert.ok(
    noLiteral.blockers.includes("identity_bound_expectation_missing"),
  );

  const scalar = mapTrialEvidence(
    { ...valid, output: "done" },
    {
      outputSchema: { type: "string" },
      requiredOutputKeys: [],
      expectedLiterals: { done: "done" },
    },
  );
  assert.equal(scalar.outcome, "failed");
  assert.ok(scalar.blockers.includes("output_contract_mismatch"));

  expectInvalid(
    () =>
      mapTrialEvidence(valid, {
        ...verification,
        requiredOutputKeys: Array.from(
          { length: 65 },
          (_, index) => `k${index}`,
        ),
      }),
    "too many keys",
  );

  const nullRevision = mapTrialEvidence(
    { ...valid, environmentRevision: null },
    verification,
  );
  assert.equal(nullRevision.outcome, "observed");
  assert.equal(nullRevision.environment.environmentRevision, null);
});

test("validation evidence rejects malformed requests and foreign roots", async () => {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
  });
  await registry.open();
  const validator = {
    validate: async () => ({
      status: "valid" as const,
      root: { ...firstRef, skillId: "other" },
      contentHash: firstRef.contentHash,
      validatorId: "validator-1",
      validatorVersion: "1",
      diagnostics: [] as [],
      dependencyRefs: [] as [],
      analysis: {} as never,
    }),
  };
  await expectInvalidAsync(
    () =>
      recordCandidateValidation(
        registry,
        validator,
        null as never,
        agentContext,
      ),
    "null request",
  );
  await assert.rejects(
    () =>
      recordCandidateValidation(
        registry,
        validator,
        {
          ref: firstRef,
          mutationId: "m",
          expectedRevision: 0,
        },
        agentContext,
      ),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "evidence_mismatch");
      return true;
    },
  );
});

test("lifecycle assessments reject malformed facts", () => {
  const cases: readonly {
    readonly caseId: string;
    readonly run: () => unknown;
  }[] = [
    {
      caseId: "unknown target",
      run: () =>
        assessPublishFacts({
          target: "derived" as never,
          hasPassedValidation: true,
          hasObservedTrial: true,
          dependencyRefs: [],
        }),
    },
    {
      caseId: "non-boolean gates",
      run: () =>
        assessPublishFacts({
          target: "base",
          hasPassedValidation: "yes" as never,
          hasObservedTrial: true,
          dependencyRefs: [],
        }),
    },
    {
      caseId: "missing candidate revision",
      run: () =>
        assessPublishFacts({
          target: "candidate",
          hasPassedValidation: true,
          hasObservedTrial: true,
          dependencyRefs: [],
        }),
    },
    {
      caseId: "missing current head",
      run: () =>
        assessPublishFacts({
          target: "candidate",
          candidateRevision: 1,
          hasPassedValidation: true,
          hasObservedTrial: true,
          dependencyRefs: [],
        }),
    },
    {
      caseId: "invalid dependency",
      run: () =>
        assessPublishFacts({
          target: "base",
          hasPassedValidation: true,
          hasObservedTrial: false,
          dependencyRefs: [{ skillId: "x" }] as never,
        }),
    },
    {
      caseId: "null publish facts",
      run: () => assessPublishFacts(null as never),
    },
    {
      caseId: "null retirement facts",
      run: () => assessSourceRetirement(null as never),
    },
    {
      caseId: "same replacement",
      run: () =>
        assessSourceRetirement({
          source: baseRef,
          replacement: baseRef,
          explicitRequest: true,
          replacementPublished: true,
          replacementHasPassedValidation: true,
          replacementHasObservedTrial: true,
          dependentRefs: [],
          replacementLineageSources: [],
          sourceStillHasIndependentUse: false,
          sourceHasPublishedRelease: true,
          historicalExecutionRefs: [],
        }),
    },
    {
      caseId: "non-boolean retirement flag",
      run: () =>
        assessSourceRetirement({
          source: baseRef,
          replacement: firstRef,
          explicitRequest: "yes" as never,
          replacementPublished: true,
          replacementHasPassedValidation: true,
          replacementHasObservedTrial: true,
          dependentRefs: [],
          replacementLineageSources: [],
          sourceStillHasIndependentUse: false,
          sourceHasPublishedRelease: true,
          historicalExecutionRefs: [],
        }),
    },
    {
      caseId: "invalid dependent",
      run: () =>
        assessSourceRetirement({
          source: baseRef,
          replacement: firstRef,
          explicitRequest: true,
          replacementPublished: true,
          replacementHasPassedValidation: true,
          replacementHasObservedTrial: true,
          dependentRefs: ["x"] as never,
          replacementLineageSources: [],
          sourceStillHasIndependentUse: false,
          sourceHasPublishedRelease: true,
          historicalExecutionRefs: [],
        }),
    },
  ];
  for (const { caseId, run } of cases) {
    expectInvalid(run, caseId);
  }
});

test("nested IR control flow is summarized without executing it", () => {
  const content = JSON.stringify({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [
        {
          type: "if",
          condition: {
            op: "exists",
            value: { type: "ref", source: "input", path: ["ready"] },
          },
          then: {
            type: "foreach",
            over: { type: "ref", source: "input", path: ["items"] },
            itemAs: "item",
            maxItems: 2,
            body: {
              type: "repeat",
              maxIterations: 2,
              body: {
                type: "call",
                callId: "move",
                target: baseRef,
                inputs: {},
              },
            },
          },
          else: {
            type: "call",
            callId: "move-else",
            target: baseRef,
            inputs: {},
          },
          unknown: {
            type: "call",
            callId: "move-unknown",
            target: baseRef,
            inputs: {},
          },
        },
      ],
    },
    outputs: { reached: { type: "literal", value: true } },
  });
  const definition = derivedDefinition({ content });
  const ref = refOf(definition);
  const profile = buildSkillBehaviorProfile({
    view: viewOf(definition),
    ref,
  });
  assert.equal(profile.ir?.nodeCount, 7);
  assert.deepEqual(profile.ir?.callTargets, [baseRef]);
  assert.deepEqual(profile.verify.outputKeys, ["reached"]);
  const hashed = viewOf(definition).definition;
  assert.deepEqual(irOutputKeysOfDefinition(hashed), ["reached"]);
  assert.deepEqual(irLiteralOutputsOfDefinition(hashed), { reached: true });
  assert.equal(irOutputKeysOfDefinition(viewOf(baseDefinition).definition), null);
  assert.equal(irLiteralOutputsOfDefinition(viewOf(baseDefinition).definition), null);
});

test("comparison exposes structural differences and validates its inputs", async () => {
  const dimensions = await compareSkills(
    reader,
    { getEvidenceRecord: async () => null },
    { subjects: [{ ref: firstRef }, { ref: baseRef }] },
  );
  const names = dimensions.differences.map((entry) => entry.dimension);
  for (const expected of [
    "identity",
    "scope",
    "contracts",
    "procedure",
    "dependencies",
    "lineage",
    "verify",
  ] as const) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }

  const cases: readonly {
    readonly caseId: string;
    readonly run: () => Promise<unknown>;
  }[] = [
    {
      caseId: "null input",
      run: () =>
        compareSkills(reader, { getEvidenceRecord: async () => null }, null as never),
    },
    {
      caseId: "subjects not array",
      run: () =>
        compareSkills(
          reader,
          { getEvidenceRecord: async () => null },
          { subjects: "x" } as never,
        ),
    },
    {
      caseId: "too many subjects",
      run: () =>
        compareSkills(reader, { getEvidenceRecord: async () => null }, {
          subjects: Array.from({ length: 17 }, (_, index) => ({
            ref: { ...firstRef, version: `1.0.${index}` },
          })),
        }),
    },
    {
      caseId: "duplicate evidence id",
      run: () =>
        compareSkills(reader, { getEvidenceRecord: async () => null }, {
          subjects: [
            { ref: firstRef, validationRecordIds: ["v1", "v1"] },
            { ref: secondRef },
          ],
        }),
    },
    {
      caseId: "too many evidence ids",
      run: () =>
        compareSkills(reader, { getEvidenceRecord: async () => null }, {
          subjects: [
            {
              ref: firstRef,
              validationRecordIds: Array.from({ length: 33 }, (_, i) => `v${i}`),
            },
            { ref: secondRef },
          ],
        }),
    },
    {
      caseId: "mixed namespace",
      run: () =>
        compareSkills(reader, { getEvidenceRecord: async () => null }, {
          subjects: [
            { ref: firstRef },
            { ref: { ...secondRef, namespace: "other.game" } },
          ],
        }),
    },
    {
      caseId: "bad game version",
      run: () =>
        compareSkills(reader, { getEvidenceRecord: async () => null }, {
          subjects: [{ ref: firstRef }, { ref: secondRef }],
          gameVersion: "r1" as never,
        }),
    },
    {
      caseId: "blank environment revision",
      run: () =>
        compareSkills(reader, { getEvidenceRecord: async () => null }, {
          subjects: [{ ref: firstRef }, { ref: secondRef }],
          environmentRevision: "",
        }),
    },
  ];
  for (const { caseId, run } of cases) {
    await expectInvalidAsync(run, caseId);
  }

  const unknownScheme = await compareSkills(
    reader,
    { getEvidenceRecord: async () => null },
    {
      subjects: [{ ref: firstRef }, { ref: secondRef }],
      gameVersion: { scheme: "other-build", value: "r1" },
    },
  );
  assert.ok(
    unknownScheme.reasons.some((reason) =>
      reason.startsWith("subject_not_compatible:"),
    ),
  );

  const nullRevisionTrial = {
    trialId: "trial:null-revision",
    ref: firstRef,
    contentHash: firstRef.contentHash,
    outcome: "observed" as const,
    environment: {
      gameVersion: { scheme: "fixture-build", value: "r1" },
      environmentRevision: null,
    },
    evidenceRefs: [],
    recordedBy: "actor",
    source: "fixture",
    recordedAt: "2026-11-17T00:00:00.000Z",
    mutationId: "m-null-revision",
  };
  const nullRevision = await compareSkills(
    reader,
    {
      getEvidenceRecord: async (id) =>
        id === "trial:null-revision" ? (nullRevisionTrial as never) : null,
    },
    {
      subjects: [
        { ref: firstRef, trialRecordIds: ["trial:null-revision"] },
        { ref: secondRef },
      ],
      environmentRevision: "env-1",
    },
  );
  assert.equal(
    nullRevision.reasons.some((reason) =>
      reason.startsWith("trial_environment_revision_mismatch:"),
    ),
    false,
  );

  const withDeclaredAndUsage = await compareSkills(
    reader,
    { getEvidenceRecord: async () => null },
    {
      subjects: [
        {
          ref: firstRef,
        },
        { ref: secondRef },
      ],
      declared: [
        { ref: firstRef, behavior: { applicability: ["blocked"] } },
      ],
    },
  );
  assert.ok(
    withDeclaredAndUsage.unverified.includes("usage_comparison_unavailable"),
  );
});

test("comparison keeps foreign and mistyped evidence out of the facts", async () => {
  const validation = {
    validationId: "validation:v1",
    ref: secondRef,
    contentHash: secondRef.contentHash,
    validatorId: "validator-1",
    validatorVersion: "1",
    status: "passed" as const,
    diagnostics: [],
    evidenceRefs: [],
    recordedBy: "actor",
    source: "fixture",
    recordedAt: "2026-11-17T00:00:00.000Z",
    mutationId: "m-v",
  };
  const trial = {
    trialId: "trial:t1",
    ref: secondRef,
    contentHash: secondRef.contentHash,
    outcome: "observed" as const,
    environment: {
      gameVersion: { scheme: "fixture-build", value: "r1" },
      environmentRevision: "env-1",
    },
    evidenceRefs: [],
    recordedBy: "actor",
    source: "fixture",
    recordedAt: "2026-11-17T00:00:00.000Z",
    mutationId: "m-t",
  };
  const records: Record<string, unknown> = {
    "validation:v1": validation,
    "trial:t1": trial,
  };
  const comparison = await compareSkills(
    reader,
    {
      getEvidenceRecord: async (id) =>
        (records[id] ?? null) as never,
    },
    {
      subjects: [
        {
          ref: firstRef,
          validationRecordIds: ["validation:v1"],
          trialRecordIds: ["trial:t1"],
        },
        { ref: secondRef },
      ],
    },
  );
  assert.ok(
    comparison.unverified.includes(
      "validation_record_ref_mismatch:validation:v1",
    ),
  );
  assert.equal(
    comparison.subjects[0]?.validationRecordIds.includes("validation:v1"),
    false,
  );
  assert.ok(comparison.unverified.includes("trial_record_ref_mismatch:trial:t1"));

  const kindMismatch = await compareSkills(
    reader,
    {
      getEvidenceRecord: async () => validation as never,
    },
    {
      subjects: [
        { ref: firstRef, trialRecordIds: ["validation:v1"] },
        { ref: secondRef },
      ],
    },
  );
  assert.ok(
    kindMismatch.unverified.includes(
      "trial_record_kind_mismatch:validation:v1",
    ),
  );
});

test("conflict limits and unknown-only evidence are reported honestly", async () => {
  await expectInvalidAsync(
    () => analyzeSkillConflicts(reader, null as never),
    "null input",
  );
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef, secondRef],
        interactions: [
          {
            signal: "execution_oscillation",
            subjects: [firstRef, secondRef],
            executionIds: ["oversized"],
            evidenceRefs: [],
            description: "x",
          },
        ],
        limits: { maxTextLength: 4 },
      }),
    "oversized execution id",
  );
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef, secondRef],
        interactions: [
          {
            signal: "execution_oscillation",
            subjects: [firstRef, secondRef],
            executionIds: ["e1"],
            evidenceRefs: [],
            description: "x",
            sequence: [
              { ref: firstRef, executionId: "e1", observedAt: 1 },
              { ref: secondRef, executionId: "e2", observedAt: 2 },
            ],
          },
        ],
        limits: { maxInteractions: 1 },
      }),
    "sequence exceeds interaction limit",
  );
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(reader, {
        subjects: [firstRef, secondRef],
        interactions: [
          {
            signal: "execution_oscillation",
            subjects: [firstRef, secondRef],
            executionIds: ["e1"],
            evidenceRefs: ["r1"],
            description: "x",
          },
          {
            signal: "selection_overlap",
            subjects: [firstRef, secondRef],
            executionIds: ["e2"],
            evidenceRefs: ["r2"],
            description: "y",
          },
        ],
        limits: { maxEvidenceRefs: 1 },
      }),
    "combined evidence exceeds limit",
  );

  const copy = derivedDefinition({ skillId: "first-copy" });
  const baseCopy = {
    ...baseDefinition,
    skillId: "move-copy",
    execution: {
      type: "base" as const,
      contract: { id: "fixture.move.exec", version: "1" },
    },
  };
  const copyReader = readerOf([
    { ref: baseRef, definition: baseDefinition },
    { ref: firstRef, definition: first },
    { ref: copyRefOf(copy), definition: copy },
    { ref: secondRef, definition: second },
    { ref: refOf(baseCopy), definition: baseCopy },
  ]);
  const basePair = await analyzeSkillConflicts(copyReader, {
    subjects: [baseRef, refOf(baseCopy)],
  });
  assert.deepEqual(basePair.report.findings, []);
  function copyRefOf(definition: typeof copy) {
    return refOf(definition);
  }
  await expectInvalidAsync(
    () =>
      analyzeSkillConflicts(copyReader, {
        subjects: [firstRef, refOf(copy)],
        declared: [
          { ref: firstRef, behavior: { applicability: ["blocked"] } },
          { ref: refOf(copy), behavior: { applicability: ["blocked"] } },
        ],
        limits: { maxFindings: 1 },
      }),
    "finding limit",
  );

  for (const sequence of [
    [
      { ref: firstRef, executionId: "e1", observedAt: 1 },
      { ref: firstRef, executionId: "e2", observedAt: 2 },
      { ref: secondRef, executionId: "e3", observedAt: 3 },
      { ref: secondRef, executionId: "e4", observedAt: 4 },
    ],
    [
      { ref: firstRef, executionId: "e1", observedAt: 1 },
      { ref: secondRef, executionId: "e2", observedAt: 2 },
      { ref: secondRef, executionId: "e3", observedAt: 3 },
      { ref: firstRef, executionId: "e4", observedAt: 4 },
    ],
  ]) {
    const analysis = await analyzeSkillConflicts(reader, {
      subjects: [firstRef, secondRef],
      interactions: [
        {
          signal: "execution_oscillation",
          subjects: [firstRef, secondRef],
          executionIds: ["e1", "e2", "e3", "e4"],
          evidenceRefs: ["r1", "r2", "r3", "r4"],
          goalRef: "goal-1",
          environmentRevision: "env-1",
          sequence,
          description: "not a stable alternation",
        },
      ],
    });
    assert.equal(
      analysis.report.findings.some(
        (finding) => finding.confidence === "observed",
      ),
      false,
    );
  }

  const unknownOnly = await analyzeSkillConflicts(reader, {
    subjects: [firstRef, secondRef],
    interactions: [
      {
        signal: "execution_oscillation",
        subjects: [firstRef, secondRef],
        executionIds: ["e1", "e2"],
        evidenceRefs: ["r1", "r2"],
        goalRef: "goal-1",
        environmentRevision: "env-1",
        sequence: [
          { ref: firstRef, executionId: "e1", observedAt: 1 },
          { ref: secondRef, executionId: "e2", observedAt: 2 },
        ],
        description: "only one alternation",
      },
    ],
  });
  assert.equal(
    unknownOnly.report.findings.every(
      (finding) => finding.confidence === "unknown",
    ),
    true,
  );
  assert.deepEqual(
    unknownOnly.suggestions.map((entry) => entry.kind),
    ["no_change"],
  );
  assert.equal(unknownOnly.report.completeness, "partial");
});


test("conflict regression plans are bounded and skip subject-less findings", () => {
  const report = {
    reportId: `sha256:${"a".repeat(64)}`,
    subjects: [firstRef, secondRef],
    scope: { namespace: "fixture.game" },
    findings: [
      {
        type: "trigger_overlap" as const,
        severity: "informational" as const,
        subjects: [firstRef],
        description: "single subject",
        evidenceRefs: [],
        confidence: "static" as const,
      },
      ...Array.from({ length: 11 }, (_, index) => ({
        type: "trigger_overlap" as const,
        severity: "informational" as const,
        subjects: [firstRef, secondRef],
        description: `pair ${index}`,
        evidenceRefs: [],
        confidence: "static" as const,
      })),
    ],
    evidenceRefs: [],
    completeness: "complete" as const,
    signals: ["selection_overlap" as const],
    contexts: [],
  };
  const scenarios = buildConflictRegressionScenarios(report);
  assert.equal(scenarios.length, 64);
});

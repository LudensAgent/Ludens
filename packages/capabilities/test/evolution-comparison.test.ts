import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  compareSkills,
  createDerivedCandidate,
} from "@ludensagent/capabilities/evolution";
import {
  createSkillRegistry,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

import {
  baseDefinition,
  baseRef,
  derivedDefinition,
} from "./evolution-helpers.ts";

const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "fixture",
  permissions: ["registry.read", "registry.base.register"],
  providerId: "provider-1",
};

const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.evidence.usage",
  ],
};

const plainReader: RegistryContext = {
  actorId: "reader-1",
  source: "fixture",
  permissions: ["registry.read"],
};

const publisherContext: RegistryContext = {
  actorId: "publisher-1",
  source: "fixture",
  permissions: ["registry.read", "registry.publish"],
};

async function openRegistry(): Promise<SkillRegistry> {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-17T00:00:00.000Z",
    idFactory: (() => {
      let id = 0;
      return () => `id-${(id += 1)}`;
    })(),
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
  return registry;
}

async function createCandidate(
  registry: SkillRegistry,
  definition: ReturnType<typeof derivedDefinition>,
  suffix: string,
): Promise<SkillRef> {
  const created = await createDerivedCandidate(
    registry,
    {
      definition,
      changeSummary: `candidate ${suffix}`,
      mutationId: `m-create-${suffix}`,
      expectedRevision: 0,
    },
    agentContext,
  );
  return created.outcome.ref;
}

async function recordEvidence(
  registry: SkillRegistry,
  ref: SkillRef,
  suffix: string,
  options: {
    readonly validationPassed: boolean;
    readonly trialOutcome: "observed" | "failed";
    readonly environmentRevision?: string;
  },
): Promise<{ readonly validationId: string; readonly trialId: string }> {
  const validation = await registry.recordValidation(
    {
      ref,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: options.validationPassed ? "passed" : "failed",
      mutationId: `m-validation-${suffix}`,
      expectedRevision: 1,
    },
    agentContext,
  );
  const trial = await registry.recordTrial(
    {
      ref,
      outcome: options.trialOutcome,
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
        environmentRevision: options.environmentRevision ?? "env-1",
      },
      evidenceRefs: [`report:${suffix}`],
      mutationId: `m-trial-${suffix}`,
      expectedRevision: 2,
    },
    agentContext,
  );
  return {
    validationId: validation.recordIds[0]!,
    trialId: trial.recordIds[0]!,
  };
}

async function comparisonFixture() {
  const registry = await openRegistry();
  const first = derivedDefinition({ skillId: "travel-a" });
  const second = derivedDefinition({
    skillId: "travel-b",
    description: "Travel through a different corridor.",
  });
  const firstRef = await createCandidate(registry, first, "a");
  const secondRef = await createCandidate(registry, second, "b");
  const firstEvidence = await recordEvidence(registry, firstRef, "a", {
    validationPassed: true,
    trialOutcome: "observed",
  });
  const secondEvidence = await recordEvidence(registry, secondRef, "b", {
    validationPassed: false,
    trialOutcome: "failed",
  });
  return {
    registry,
    reader: {
      getExact: (ref: SkillRef) => registry.getExact(ref, agentContext),
    },
    evidenceReader: {
      getEvidenceRecord: (id: string) =>
        registry.getEvidenceRecord(id, agentContext),
    },
    firstRef,
    secondRef,
    firstEvidence,
    secondEvidence,
  };
}

test("comparison reports transparent differences without a score or ranking", async () => {
  const fixture = await comparisonFixture();
  const comparison = await compareSkills(
    fixture.reader,
    fixture.evidenceReader,
    {
      subjects: [
        {
          ref: fixture.firstRef,
          validationRecordIds: [fixture.firstEvidence.validationId],
          trialRecordIds: [fixture.firstEvidence.trialId],
        },
        {
          ref: fixture.secondRef,
          validationRecordIds: [fixture.secondEvidence.validationId],
          trialRecordIds: [fixture.secondEvidence.trialId],
        },
      ],
    },
  );

  assert.equal(comparison.comparable, true);
  assert.deepEqual(comparison.reasons, []);

  const compatible = await compareSkills(
    fixture.reader,
    fixture.evidenceReader,
    {
      subjects: [
        {
          ref: fixture.firstRef,
          validationRecordIds: [fixture.firstEvidence.validationId],
          trialRecordIds: [fixture.firstEvidence.trialId],
        },
        {
          ref: fixture.secondRef,
          validationRecordIds: [fixture.secondEvidence.validationId],
          trialRecordIds: [fixture.secondEvidence.trialId],
        },
      ],
      gameVersion: { scheme: "fixture-build", value: "r1" },
      environmentRevision: "env-1",
    },
  );
  assert.equal(compatible.comparable, true);
  assert.deepEqual(compatible.reasons, []);
  assert.deepEqual(Object.keys(comparison).sort(), [
    "comparable",
    "differences",
    "reasons",
    "subjects",
    "unverified",
  ]);
  const dimensions = comparison.differences.map((entry) => entry.dimension);
  assert.ok(dimensions.includes("identity"));
  assert.ok(dimensions.includes("validation"));
  assert.ok(dimensions.includes("trial"));
  assert.ok(
    comparison.unverified.includes("usage_comparison_unavailable"),
    "missing usage data must be declared, not invented",
  );
  assert.ok(
    comparison.unverified.includes("trial_goal_comparability_unavailable"),
  );
  assert.equal(
    (comparison as unknown as { score?: unknown }).score,
    undefined,
  );
});

test("different game version schemes or incompatible actual versions are not comparable", async () => {
  const fixture = await comparisonFixture();
  const otherScheme = derivedDefinition({
    skillId: "travel-c",
    description: "A Skill built for another game build.",
    gameVersionRequirement: {
      type: "exact",
      scheme: "other-build",
      value: "r1",
    },
  });
  const otherRef = await createCandidate(fixture.registry, otherScheme, "c");
  await recordEvidence(fixture.registry, otherRef, "c", {
    validationPassed: true,
    trialOutcome: "observed",
  });

  const schemeComparison = await compareSkills(
    fixture.reader,
    fixture.evidenceReader,
    {
      subjects: [{ ref: fixture.firstRef }, { ref: otherRef }],
    },
  );
  assert.equal(schemeComparison.comparable, false);
  assert.ok(
    schemeComparison.reasons.includes("subject_game_version_schemes_differ"),
  );

  const incompatible = await compareSkills(
    fixture.reader,
    fixture.evidenceReader,
    {
      subjects: [{ ref: fixture.firstRef }, { ref: fixture.secondRef }],
      gameVersion: { scheme: "fixture-build", value: "r9" },
    },
  );
  assert.equal(incompatible.comparable, false);
  assert.ok(
    incompatible.reasons.some((reason) =>
      reason.startsWith("subject_not_compatible:"),
    ),
  );
});

test("missing trial evidence and differing trial environments block comparability", async () => {
  const fixture = await comparisonFixture();
  const missing = await compareSkills(
    fixture.reader,
    fixture.evidenceReader,
    {
      subjects: [
        { ref: fixture.firstRef },
        { ref: fixture.secondRef },
      ],
    },
  );
  assert.equal(missing.comparable, false);
  assert.ok(missing.reasons.includes("trial_evidence_incomplete"));
  assert.ok(
    missing.unverified.some((entry) =>
      entry.startsWith("trial_evidence_missing:"),
    ),
  );

  const third = derivedDefinition({
    skillId: "travel-d",
    description: "Travel with a different environment.",
  });
  const thirdRef = await createCandidate(fixture.registry, third, "d");
  const thirdEvidence = await recordEvidence(fixture.registry, thirdRef, "d", {
    validationPassed: true,
    trialOutcome: "observed",
    environmentRevision: "env-2",
  });
  const differing = await compareSkills(
    fixture.reader,
    fixture.evidenceReader,
    {
      subjects: [
        {
          ref: fixture.firstRef,
          trialRecordIds: [fixture.firstEvidence.trialId],
        },
        { ref: thirdRef, trialRecordIds: [thirdEvidence.trialId] },
      ],
    },
  );
  assert.equal(differing.comparable, false);
  assert.ok(differing.reasons.includes("trial_environments_differ"));

  const revisionMismatch = await compareSkills(
    fixture.reader,
    fixture.evidenceReader,
    {
      subjects: [
        {
          ref: fixture.firstRef,
          trialRecordIds: [fixture.firstEvidence.trialId],
        },
        { ref: thirdRef, trialRecordIds: [thirdEvidence.trialId] },
      ],
      environmentRevision: "env-1",
    },
  );
  assert.ok(
    revisionMismatch.reasons.some((reason) =>
      reason.startsWith("trial_environment_revision_mismatch:"),
    ),
  );
});

test("comparison validates exact subject bounds and evidence ownership", async () => {
  const fixture = await comparisonFixture();
  const cases: readonly {
    readonly caseId: string;
    readonly run: () => Promise<unknown>;
  }[] = [
    {
      caseId: "single subject",
      run: () =>
        compareSkills(fixture.reader, fixture.evidenceReader, {
          subjects: [{ ref: fixture.firstRef }],
        }),
    },
    {
      caseId: "duplicate subject",
      run: () =>
        compareSkills(fixture.reader, fixture.evidenceReader, {
          subjects: [{ ref: fixture.firstRef }, { ref: fixture.firstRef }],
        }),
    },
    {
      caseId: "foreign evidence record",
      run: () =>
        compareSkills(fixture.reader, fixture.evidenceReader, {
          subjects: [
            {
              ref: fixture.firstRef,
              trialRecordIds: [fixture.secondEvidence.trialId],
            },
            { ref: fixture.secondRef },
          ],
        }),
    },
  ];

  for (const { caseId, run } of cases) {
    if (caseId === "foreign evidence record") {
      const comparison = await run();
      assert.equal(
        (comparison as Awaited<ReturnType<typeof compareSkills>>).unverified
          .some((entry) => entry.startsWith("trial_record_ref_mismatch:")),
        true,
        caseId,
      );
      continue;
    }
    await assert.rejects(
      run,
      (error: unknown) => {
        assert.ok(error instanceof Error, `${caseId}: Error`);
        return true;
      },
      caseId,
    );
  }
});

test("draft evidence is hidden without candidate-read permission", async () => {
  const fixture = await comparisonFixture();

  const hidden = await fixture.registry.getEvidenceRecord(
    fixture.firstEvidence.validationId,
    plainReader,
  );
  assert.equal(hidden, null);

  const visible = await fixture.registry.getEvidenceRecord(
    fixture.firstEvidence.validationId,
    agentContext,
  );
  assert.ok(visible !== null && "validationId" in visible);
  assert.equal(visible.validationId, fixture.firstEvidence.validationId);

  const namespaceScoped: RegistryContext = {
    ...plainReader,
    readableNamespaces: ["other.game"],
  };
  await assert.rejects(
    () =>
      fixture.registry.getEvidenceRecord(
        fixture.firstEvidence.validationId,
        namespaceScoped,
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "not_found");
      return true;
    },
  );
});

test("usage records bind the exact release and remain readable by id", async () => {
  const registry = await openRegistry();
  const validation = await registry.recordValidation(
    {
      ref: baseRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-base-validation",
      expectedRevision: 1,
    },
    agentContext,
  );
  const published = await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      mutationId: "m-base-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );
  assert.ok(published.recordIds.length > 0);
  const view = await registry.getExact(baseRef, agentContext);
  const release = view.releases[0];
  assert.ok(release);

  const usage = await registry.recordUsage(
    {
      ref: baseRef,
      releaseId: release.releaseId,
      executionId: "execution-1",
      summary: "execution-1: completed",
      mutationId: "m-usage",
      expectedRevision: 3,
    },
    agentContext,
  );
  const record = await registry.getEvidenceRecord(
    usage.recordIds[0]!,
    plainReader,
  );
  assert.ok(record !== null && "usageId" in record);
  assert.equal(record.releaseId, release.releaseId);
  assert.equal(record.executionId, "execution-1");
  assert.equal(
    (record as { readonly validationId?: string }).validationId,
    undefined,
  );

  assert.ok(validation.recordIds.length > 0);
  const missing = await registry.getEvidenceRecord("usage:missing", agentContext);
  assert.equal(missing, null);
  for (const id of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    assert.equal(
      await registry.getEvidenceRecord(id, providerContext),
      null,
      id,
    );
  }
});

test("trial environment identity does not collide on concatenated strings", async () => {
  const fixture = await comparisonFixture();
  const firstRef = fixture.firstRef;
  const secondRef = fixture.secondRef;
  const reader = fixture.reader;
  const firstTrial = {
    trialId: "trial:env-1",
    ref: firstRef,
    contentHash: firstRef.contentHash,
    outcome: "observed" as const,
    environment: {
      gameVersion: { scheme: "a", value: "b@c" },
      environmentRevision: "d",
    },
    evidenceRefs: [],
    recordedBy: "actor",
    source: "fixture",
    recordedAt: "2026-11-17T00:00:00.000Z",
    mutationId: "m-env-1",
  };
  const secondTrial = {
    trialId: "trial:env-2",
    ref: secondRef,
    contentHash: secondRef.contentHash,
    outcome: "observed" as const,
    environment: {
      gameVersion: { scheme: "a", value: "b" },
      environmentRevision: "c@d",
    },
    evidenceRefs: [],
    recordedBy: "actor",
    source: "fixture",
    recordedAt: "2026-11-17T00:00:00.000Z",
    mutationId: "m-env-2",
  };
  const records: Record<string, unknown> = {
    "trial:env-1": firstTrial,
    "trial:env-2": secondTrial,
  };
  const comparison = await compareSkills(
    reader,
    {
      getEvidenceRecord: async (id) =>
        (records[id] ?? null) as never,
    },
    {
      subjects: [
        { ref: firstRef, trialRecordIds: ["trial:env-1"] },
        { ref: secondRef, trialRecordIds: ["trial:env-2"] },
      ],
    },
  );
  assert.ok(comparison.reasons.includes("trial_environments_differ"));
});

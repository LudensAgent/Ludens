import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  analyzeSkillConflicts,
  assessPublishFacts,
  buildConflictRegressionScenarios,
  assessSourceRetirement,
  compareSkills,
  createDerivedCandidate,
  createMergeCandidate,
  mapTrialEvidence,
  readHistoricalDefinition,
  recordCandidateValidation,
  reviseDerivedCandidate,
} from "@ludensagent/capabilities/evolution";
import {
  createSkillRegistry,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createSkillLockedClosureValidator } from "@ludensagent/capabilities/resolution";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";
import type {
  ContractDefinition,
  ContractResolver,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import {
  createSkillValidator,
  type SkillValidator,
} from "@ludensagent/capabilities/validation/validator";

import { baseDefinition, baseRef } from "./evolution-helpers.ts";

const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "acceptance",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.evidence.usage",
  ],
};

const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "acceptance",
  permissions: ["registry.read", "registry.base.register"],
  providerId: "provider-1",
};

const publisherContext: RegistryContext = {
  actorId: "publisher-1",
  source: "acceptance",
  permissions: ["registry.read", "registry.publish"],
};

const lifecycleContext: RegistryContext = {
  actorId: "admin-1",
  source: "acceptance",
  permissions: ["registry.read", "registry.lifecycle"],
};

const permissive = { type: "object", fields: {}, additional: true } as const;
const travelOutput = {
  type: "object",
  fields: { reached: { type: "boolean" } },
  additional: false,
} as const;

function contract(
  id: string,
  output: SkillDataSchema = permissive,
): ContractDefinition {
  return {
    ref: { id, version: "1" },
    input: permissive,
    output,
  };
}

const contractResolver: ContractResolver = {
  async resolve(ref) {
    const known: readonly ContractDefinition[] = [
      contract("fixture.move.input"),
      contract("fixture.move.output"),
      contract("fixture.travel.input"),
      contract("fixture.travel.output", travelOutput),
      contract("fixture.explore.input"),
      contract("fixture.explore.output"),
    ];
    return (
      known.find(
        (entry) =>
          entry.ref.id === ref.id && entry.ref.version === ref.version,
      ) ?? null
    );
  },
};

function ir(target: SkillRef): string {
  return JSON.stringify({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: { type: "call", callId: "move", target, inputs: {} },
    outputs: { reached: { type: "literal", value: true } },
  });
}

function derived(options: {
  readonly skillId: string;
  readonly version?: string;
  readonly description: string;
  readonly lineage: {
    readonly relation: "derived-from" | "combined-from";
    readonly sources: readonly SkillRef[];
  };
  readonly dependencyRefs?: readonly SkillRef[];
}): Parameters<typeof createDerivedCandidate>[1]["definition"] {
  const dependencies = options.dependencyRefs ?? [baseRef];
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId: options.skillId,
    version: options.version ?? "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: options.description,
    inputContract: { id: "fixture.travel.input", version: "1" },
    outputContract: { id: "fixture.travel.output", version: "1" },
    execution: {
      type: "derived",
      artifact: { id: "fixture.travel.ir", version: "1", content: ir(baseRef) },
    },
    dependencyRefs: [...dependencies],
    lineage: options.lineage,
  };
}

function trialFact(
  ref: SkillRef,
  executionId: string,
  scenario: string,
): Parameters<typeof mapTrialEvidence>[0] {
  return {
    executionId,
    root: ref,
    status: "completed",
    completeness: "complete",
    output: { reached: true },
    evidenceRefs: [`report:${executionId}`, `scenario:${scenario}`],
    gameVersion: { scheme: "fixture-build", value: "r1" },
    environmentRevision: "env-1",
    callStatuses: ["completed"],
  };
}

async function evidenceFor(
  registry: SkillRegistry,
  ref: SkillRef,
  validator: SkillValidator,
  options: {
    readonly validationRevision: number;
    readonly trialRevision: number;
    readonly executionId: string;
    readonly scenario: string;
  },
): Promise<{ readonly validationId: string; readonly trialId: string }> {
  const validation = await recordCandidateValidation(
    registry,
    validator,
    {
      ref,
      mutationId: `m-validation-${ref.skillId}-${ref.version}`,
      expectedRevision: options.validationRevision,
    },
    agentContext,
  );
  assert.equal(validation.recorded, true);
  assert.equal(validation.status, "passed");
  const evidence = mapTrialEvidence(
    trialFact(ref, options.executionId, options.scenario),
    {
      outputSchema: travelOutput,
      requiredOutputKeys: ["reached"],
      expectedLiterals: { reached: true },
    },
  );
  assert.equal(evidence.outcome, "observed");
  const trial = await registry.recordTrial(
    {
      ref,
      outcome: evidence.outcome,
      environment: evidence.environment,
      evidenceRefs: evidence.evidenceRefs,
      mutationId: `m-trial-${ref.skillId}-${ref.version}`,
      expectedRevision: options.trialRevision,
    },
    agentContext,
  );
  return {
    validationId: validation.recordId!,
    trialId: trial.recordIds[0]!,
  };
}

test("L6.5 end-to-end derivation, conflict, merge, publish and recovery", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ludens-l65-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filePath = join(directory, "registry.json");

  let registry: SkillRegistry;
  const contractResolverFor = contractResolver;
  const closure = createSkillLockedClosureValidator({
    registry: () => registry,
    context: agentContext,
    contractResolver: contractResolverFor,
  });
  registry = createSkillRegistry({
    store: createFileRegistryStore({ filePath }),
    clock: () => "2026-11-17T00:00:00.000Z",
    lockedClosureValidator: closure,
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
  const reader = {
    getExact: (ref: SkillRef) => registry.getExact(ref, agentContext),
  };
  const validator = createSkillValidator({
    reader,
    contractResolver: contractResolverFor,
  });

  // 1. Create and revise one candidate; the old revision remains immutable.
  const travel = derived({
    skillId: "travel",
    description: "Travel safely through a corridor.",
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const travelCreated = await createDerivedCandidate(
    registry,
    {
      definition: travel,
      changeSummary: "initial travel candidate",
      mutationId: "m-create-travel",
      expectedRevision: 0,
    },
    agentContext,
  );
  const travelFirst = await readHistoricalDefinition(
    reader,
    travelCreated.outcome.ref,
  );
  assert.equal(travelFirst.source.contentHash, travelCreated.outcome.ref.contentHash);

  const travelRevised = derived({
    skillId: "travel",
    version: "1.0.1",
    description: "Travel safely with a verified corridor check.",
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const revised = await reviseDerivedCandidate(
    registry,
    {
      namespace: "fixture.game",
      skillId: "travel",
      candidateRevision: 1,
      definition: travelRevised,
      changeSummary: "revise travel after review",
      mutationId: "m-revise-travel",
      expectedRevision: 1,
    },
    agentContext,
  );
  assert.notEqual(
    revised.outcome.ref.contentHash,
    travelCreated.outcome.ref.contentHash,
  );
  const travelEvidence = await evidenceFor(registry, revised.outcome.ref, validator, {
    validationRevision: 2,
    trialRevision: 3,
    executionId: "exec-travel",
    scenario: "oscillation-1",
  });
  await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: "fixture.game",
        skillId: "travel",
        candidateRevision: 2,
      },
      mutationId: "m-publish-travel",
      expectedRevision: 4,
    },
    publisherContext,
  );

  // 2. A second Skill with the same responsibility, used for conflict analysis.
  const evacuate = derived({
    skillId: "evacuate",
    description: "Evacuate a dangerous corridor.",
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const evacuateCreated = await createDerivedCandidate(
    registry,
    {
      definition: evacuate,
      changeSummary: "evacuation candidate",
      mutationId: "m-create-evacuate",
      expectedRevision: 0,
    },
    agentContext,
  );
  const evacuateEvidence = await evidenceFor(
    registry,
    evacuateCreated.outcome.ref,
    validator,
    {
      validationRevision: 1,
      trialRevision: 2,
      executionId: "exec-evacuate",
      scenario: "oscillation-1",
    },
  );

  const analysis = await analyzeSkillConflicts(reader, {
    subjects: [revised.outcome.ref, evacuateCreated.outcome.ref],
    declared: [
      {
        ref: revised.outcome.ref,
        behavior: { applicability: ["route is blocked"] },
      },
      {
        ref: evacuateCreated.outcome.ref,
        behavior: { applicability: ["route is blocked", "danger nearby"] },
      },
    ],
    interactions: [
      {
        signal: "execution_oscillation",
        subjects: [revised.outcome.ref, evacuateCreated.outcome.ref],
        executionIds: ["e1", "e2", "e3", "e4"],
        evidenceRefs: ["report:e1", "report:e2", "report:e3", "report:e4"],
        goalRef: "goal-1",
        environmentRevision: "env-1",
        gameVersion: { scheme: "fixture-build", value: "r1" },
        sequence: [
          { ref: revised.outcome.ref, executionId: "e1", observedAt: 1 },
          { ref: evacuateCreated.outcome.ref, executionId: "e2", observedAt: 2 },
          { ref: revised.outcome.ref, executionId: "e3", observedAt: 3 },
          { ref: evacuateCreated.outcome.ref, executionId: "e4", observedAt: 4 },
        ],
        description: "travel and evacuate alternated twice on one goal",
      },
    ],
  });
  assert.ok(
    analysis.report.findings.some(
      (finding) =>
        finding.type === "procedure_conflict" &&
        finding.confidence === "observed",
    ),
  );
  assert.ok(
    analysis.report.findings.some(
      (finding) =>
        finding.type === "trigger_overlap" && finding.confidence === "inferred",
    ),
  );
  assert.ok(analysis.suggestions.some((entry) => entry.kind === "merge"));
  const regression = buildConflictRegressionScenarios(analysis.report);
  assert.ok(
    regression.some((scenario) => scenario.id.endsWith(":overlap")),
    "the merged candidate must retain the original overlap regression scenario",
  );

  // 3. Keep-separate: an unrelated Skill with overlapping selection is not merged.
  const explore = derived({
    skillId: "explore",
    description: "Explore an unknown area.",
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const exploreCreated = await createDerivedCandidate(
    registry,
    {
      definition: explore,
      changeSummary: "exploration candidate",
      mutationId: "m-create-explore",
      expectedRevision: 0,
    },
    agentContext,
  );
  const keepSeparate = await analyzeSkillConflicts(reader, {
    subjects: [revised.outcome.ref, exploreCreated.outcome.ref],
    interactions: [
      {
        signal: "selection_overlap",
        subjects: [revised.outcome.ref, exploreCreated.outcome.ref],
        executionIds: ["e5"],
        evidenceRefs: ["report:e5"],
        goalRef: "goal-2",
        description: "both were considered",
      },
    ],
  });
  assert.deepEqual(keepSeparate.report.findings, []);
  assert.deepEqual(
    keepSeparate.suggestions.map((entry) => entry.kind),
    ["no_change"],
  );

  // 4. Merge into a new candidate with combined lineage and only real call targets.
  const integrated = derived({
    skillId: "integrated-travel",
    description: "Integrate travel and evacuation under one verified procedure.",
    lineage: {
      relation: "combined-from",
      sources: [revised.outcome.ref, evacuateCreated.outcome.ref],
    },
    dependencyRefs: [baseRef],
  });
  const merged = await createMergeCandidate(
    registry,
    {
      definition: integrated,
      changeSummary: `merge informed by conflict report ${analysis.report.reportId}`,
      mutationId: "m-create-merge",
      expectedRevision: 0,
      conflictReportId: analysis.report.reportId,
    },
    agentContext,
  );
  assert.equal(merged.conflictReportId, analysis.report.reportId);
  const mergedEvidence = await evidenceFor(
    registry,
    merged.outcome.ref,
    validator,
    {
      validationRevision: 1,
      trialRevision: 2,
      executionId: "exec-integrated",
      scenario: "oscillation-1-regression",
    },
  );

  const comparison = await compareSkills(
    reader,
    {
      getEvidenceRecord: (id) => registry.getEvidenceRecord(id, agentContext),
    },
    {
      subjects: [
        {
          ref: revised.outcome.ref,
          validationRecordIds: [travelEvidence.validationId],
          trialRecordIds: [travelEvidence.trialId],
        },
        {
          ref: merged.outcome.ref,
          validationRecordIds: [mergedEvidence.validationId],
          trialRecordIds: [mergedEvidence.trialId],
        },
      ],
    },
  );
  assert.equal(comparison.comparable, true);
  assert.ok(
    comparison.differences.some((entry) => entry.dimension === "lineage"),
  );

  const publishFacts = assessPublishFacts({
    target: "candidate",
    candidateRevision: 1,
    currentCandidateHead: 1,
    hasPassedValidation: true,
    hasObservedTrial: true,
    dependencyRefs: [baseRef],
  });
  assert.equal(publishFacts.suppliedGatesSatisfied, true);
  await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: "fixture.game",
        skillId: "integrated-travel",
        candidateRevision: 1,
      },
      mutationId: "m-publish-integrated",
      expectedRevision: 3,
    },
    publisherContext,
  );

  // 5. Source retirement is an explicit, separate decision.
  const retirement = assessSourceRetirement({
    source: revised.outcome.ref,
    replacement: merged.outcome.ref,
    explicitRequest: true,
    replacementPublished: true,
    replacementHasPassedValidation: true,
    replacementHasObservedTrial: true,
    dependentRefs: [],
    replacementLineageSources: [revised.outcome.ref, evacuateCreated.outcome.ref],
    sourceStillHasIndependentUse: false,
    sourceHasPublishedRelease: true,
    historicalExecutionRefs: ["exec-travel"],
  });
  assert.equal(retirement.allowed, true);
  assert.equal(retirement.recommended, true);
  await registry.deprecate(
    {
      ref: revised.outcome.ref,
      reason: "integrated-travel replaces the merged behavior",
      mutationId: "m-deprecate-travel",
      expectedRevision: 5,
    },
    lifecycleContext,
  );

  // 6. Close and reopen: every fact survives and old content stays readable.
  await registry.close();
  registry = createSkillRegistry({
    store: createFileRegistryStore({ filePath }),
    clock: () => "2026-11-17T00:00:00.000Z",
  });
  await registry.open();
  const reopenedReader = {
    getExact: (ref: SkillRef) => registry.getExact(ref, agentContext),
  };

  const mergedCandidate = await registry.getCandidate(
    "fixture.game",
    "integrated-travel",
    1,
    agentContext,
  );
  assert.equal(mergedCandidate.status, "open");
  assert.equal(mergedCandidate.lineage?.relation, "combined-from");
  assert.deepEqual(mergedCandidate.definition.dependencyRefs, [baseRef]);
  assert.equal(mergedCandidate.validationRecordIds.length, 1);
  assert.equal(mergedCandidate.trialRecordIds.length, 1);

  const mergedExact = await reopenedReader.getExact(merged.outcome.ref);
  assert.equal(mergedExact.releases[0]?.status, "active");
  const deprecated = await reopenedReader.getExact(revised.outcome.ref);
  assert.equal(deprecated.releases[0]?.status, "deprecated");
  const historical = await readHistoricalDefinition(
    reopenedReader,
    travelCreated.outcome.ref,
  );
  assert.equal(historical.definition.version, "1.0.0");

  const trialRecord = await registry.getEvidenceRecord(
    mergedEvidence.trialId,
    agentContext,
  );
  assert.ok(trialRecord !== null && "trialId" in trialRecord);
  assert.equal(trialRecord.outcome, "observed");

  // 7. A replay of the publish mutation is idempotent.
  const replay = await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: "fixture.game",
        skillId: "integrated-travel",
        candidateRevision: 1,
      },
      mutationId: "m-publish-integrated",
      expectedRevision: 3,
    },
    publisherContext,
  );
  assert.ok(replay.recordIds.length > 0);

  // 8. Usage is release-bound; the evacuate trial remains candidate evidence.
  const mergedRelease = mergedExact.releases[0]!;
  const usage = await registry.recordUsage(
    {
      ref: merged.outcome.ref,
      releaseId: mergedRelease.releaseId,
      executionId: "exec-integrated",
      summary: "observed the integrated Skill",
      mutationId: "m-usage-integrated",
      expectedRevision: 4,
    },
    agentContext,
  );
  const usageRecord = await registry.getEvidenceRecord(
    usage.recordIds[0]!,
    agentContext,
  );
  assert.ok(usageRecord !== null && "usageId" in usageRecord);
  assert.equal(usageRecord.releaseId, mergedRelease.releaseId);
  assert.notEqual(evacuateEvidence.trialId, mergedEvidence.trialId);
  assert.equal(mergedCandidate.trialRecordIds.includes(evacuateEvidence.trialId), false);

  await registry.close();
});

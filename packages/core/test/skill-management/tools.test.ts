import assert from "node:assert/strict";
import test from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import {
  computeFixedDescriptionFingerprint,
  type FixedExecutionDescription,
} from "@ludensagent/capabilities/resolution";
import {
  computeContentHash,
  createSkillRegistry,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import { createExecutionMaterial, createInMemoryExecutionMaterialStore } from "@ludensagent/execution";
import {
  createSkillManagementTools,
  SKILL_MANAGE_TOOL_NAME,
} from "@ludensagent/core/skill-management";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";

const baseDefinition = {
  kind: "base" as const,
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "exact" as const,
    scheme: "fixture-build",
    value: "r1",
  },
  description: "Move to a block.",
  inputContract: { id: "fixture.move.input", version: "1" },
  outputContract: { id: "fixture.move.output", version: "1" },
  execution: {
    type: "base" as const,
    contract: { id: "fixture.move.exec", version: "1" },
  },
  dependencyRefs: [] as const,
  lineage: null,
};

const baseRef: SkillRef = {
  namespace: baseDefinition.namespace,
  skillId: baseDefinition.skillId,
  version: baseDefinition.version,
  contentHash: computeContentHash(baseDefinition),
};

const scanDefinition = {
  ...baseDefinition,
  skillId: "scan",
  description: "Scan the nearby area.",
  inputContract: { id: "fixture.scan.input", version: "1" },
  outputContract: { id: "fixture.scan.output", version: "1" },
  execution: {
    type: "base" as const,
    contract: { id: "fixture.scan.exec", version: "1" },
  },
};

const scanRef: SkillRef = {
  namespace: scanDefinition.namespace,
  skillId: scanDefinition.skillId,
  version: scanDefinition.version,
  contentHash: computeContentHash(scanDefinition),
};

const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "fixture",
  permissions: ["registry.read", "registry.base.register"],
  providerId: "provider-1",
};

const readContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: ["registry.read", "registry.candidate.read"],
};

const candidateContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
  ],
};

const evidenceContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.evidence.usage",
  ],
};

const publisherContext: RegistryContext = {
  actorId: "publisher-1",
  source: "fixture",
  permissions: ["registry.read", "registry.publish"],
};

const lifecycleContext: RegistryContext = {
  actorId: "admin-1",
  source: "fixture",
  permissions: ["registry.read", "registry.lifecycle"],
};

const toolContext: ToolCallContext = {
  sessionId: "session-1",
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
  signal: new AbortController().signal,
};

function derivedDefinition(skillId: string, description = "Travel safely.") {
  return {
    kind: "derived" as const,
    namespace: "fixture.game",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of" as const,
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description,
    inputContract: { id: "fixture.travel.input", version: "1" },
    outputContract: { id: "fixture.travel.output", version: "1" },
    execution: {
      type: "derived" as const,
      artifact: {
        id: "fixture.travel.ir",
        version: "1",
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          root: {
            type: "call",
            callId: "move-once",
            target: baseRef,
            inputs: {},
          },
          outputs: { reached: { type: "literal", value: true } },
        }),
      },
    },
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from" as const, sources: [baseRef] },
  };
}

function refOf(definition: ReturnType<typeof derivedDefinition>): SkillRef {
  return {
    namespace: definition.namespace,
    skillId: definition.skillId,
    version: definition.version,
    contentHash: computeContentHash(definition),
  };
}

async function fixture(resolveSkillName?: (identifier: string) => Promise<SkillRef | null>): Promise<{
  readonly registry: SkillRegistry;
  readonly tool: ReturnType<typeof createSkillManagementTools>[number];
  readonly materialStore: ReturnType<typeof createInMemoryExecutionMaterialStore>;
}> {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-17T00:00:00.000Z",
    idFactory: (() => {
      let id = 0;
      return () => `id-${(id += 1)}`;
    })(),
    lockedClosureValidator: {
      validate: async () => ({ status: "valid" }),
    },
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
  await registry.registerBase(
    {
      definition: scanDefinition,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.scan.exec", version: "1" },
      implementation: {
        implementationId: "fixture.scan",
        implementationVersion: "1",
        bindingKey: "fixture.scan.binding",
      },
      mutationId: "m-scan",
      expectedRevision: 0,
    },
    providerContext,
  );
  const materialStore = createInMemoryExecutionMaterialStore();
  const [tool] = createSkillManagementTools({
    registry,
    reader: { getExact: (ref) => registry.getExact(ref, readContext) },
    evidenceReader: {
      getEvidenceRecord: (id) => registry.getEvidenceRecord(id, readContext),
    },
    validator: {
      validate: async (ref) => ({
        status: "valid",
        root: ref,
        contentHash: ref.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [],
        dependencyRefs: [],
        analysis: {} as never,
      }),
    },
    materialStore,
    ...(resolveSkillName === undefined ? {} : { resolveSkillName }),
    resolveOutputContract: async () => ({
      type: "object",
      fields: {},
      additional: true,
    }),
    contexts: {
      candidate: candidateContext,
      evidence: evidenceContext,
      publish: publisherContext,
      lifecycle: lifecycleContext,
    },
    allowedDerivedFormats: ["ludens.skill-js", "ludens.skill-ir"],
  });
  return { registry, tool, materialStore };
}

async function call(
  tool: Awaited<ReturnType<typeof fixture>>["tool"],
  op: string,
  payload: Record<string, unknown>,
) {
  assert.ok(tool !== undefined);
  assert.equal(tool.name, SKILL_MANAGE_TOOL_NAME);
  const result = await tool.handler({ op, payload }, toolContext);
  return result;
}

test("inspect and conflict are read-only and do not advance the catalog", async () => {
  const { registry, tool } = await fixture();
  const before = await registry.getCatalogRevision(readContext);

  const inspected = await call(tool, "inspect", { ref: baseRef });
  assert.equal(inspected.status, "completed");
  const profile = JSON.parse(inspected.content) as { ref: SkillRef };
  assert.deepEqual(profile.ref, baseRef);

  const conflict = await call(tool, "conflict", {
    subjects: [baseRef, scanRef],
  });
  assert.equal(conflict.status, "completed");
  assert.ok(
    Array.isArray(
      (JSON.parse(conflict.content) as { report: { findings: unknown[] } })
        .report.findings,
    ),
  );

  const after = await registry.getCatalogRevision(readContext);
  assert.equal(after, before);
});

test("derive and revise reject immutable base IDs and accept a distinct wrapper", async () => {
  const { registry, tool } = await fixture();
  for (const op of ["derive", "revise"]) {
    const rejected = await call(tool, op, {
      definition: { ...derivedDefinition("move"), version: "1.0.1" },
      changeSummary: "Wrap movement",
      expectedRevision: 1,
    });
    assert.equal(rejected.status, "failed", op);
    assert.equal(rejected.metadata?.errorCode, "invalid_input", op);
    assert.equal(rejected.content, `Cannot ${op} "fixture.game/move" because it is an immutable adapter-backed base Skill; choose a distinct derived wrapper skillId (for example "move_verified").`);
  }
  assert.equal((await registry.getExact(baseRef, readContext)).aggregateRevision, 1);

  const wrapper = derivedDefinition("move_verified");
  const derived = await call(tool, "derive", {
    definition: wrapper,
    changeSummary: "Wrap movement",
  });
  assert.equal(derived.status, "completed", derived.content);
  const revised = await call(tool, "revise", {
    namespace: wrapper.namespace,
    skillId: wrapper.skillId,
    definition: { ...wrapper, version: "1.0.1", description: "Revised wrapper." },
    changeSummary: "Clarify movement",
  });
  assert.equal(revised.status, "completed", revised.content);
});

test("derive creates only a candidate and does not validate, trial or publish it", async () => {
  const { registry, tool } = await fixture();
  const definition = derivedDefinition("travel");
  const result = await call(tool, "derive", {
    definition,
    changeSummary: "create the first candidate",
    mutationId: "m-derive",
    expectedRevision: 0,
  });
  assert.equal(result.status, "completed");
  const outcome = JSON.parse(result.content) as {
    outcome: { ref: SkillRef; recordIds: string[] };
    conflictReportId: string | null;
  };
  assert.deepEqual(outcome.outcome.ref, refOf(definition));
  assert.equal(outcome.conflictReportId, null);

  const view = await registry.getCandidate(
    "fixture.game",
    "travel",
    1,
    candidateContext,
  );
  assert.deepEqual(view.validationRecordIds, []);
  assert.deepEqual(view.trialRecordIds, []);
  assert.equal(view.status, "open");
});

test("validate records exact-hash evidence, while publish still requires the full gate", async () => {
  const { registry, tool } = await fixture();
  const definition = derivedDefinition("travel");
  const derived = refOf(definition);
  await call(tool, "derive", {
    definition,
    changeSummary: "candidate",
    mutationId: "m-derive",
    expectedRevision: 0,
  });

  const validation = await call(tool, "validate", {
    ref: derived,
    mutationId: "m-validate",
    expectedRevision: 1,
  });
  assert.equal(validation.status, "completed");
  const view = await registry.getCandidate(
    "fixture.game",
    "travel",
    1,
    candidateContext,
  );
  assert.equal(view.validationRecordIds.length, 1);
  assert.deepEqual(view.trialRecordIds, []);

  const blocked = await call(tool, "publish", {
    target: {
      type: "candidate",
      namespace: "fixture.game",
      skillId: "travel",
      candidateRevision: 1,
    },
    mutationId: "m-publish-blocked",
    expectedRevision: 2,
  });
  assert.equal(blocked.status, "failed");
  assert.equal(
    (blocked.metadata as { errorCode?: string }).errorCode,
    "evidence_missing",
  );
});

test("publish succeeds only after explicit validation and observed trial evidence", async () => {
  const { registry, tool } = await fixture();
  const definition = derivedDefinition("travel");
  const derived = refOf(definition);
  await call(tool, "derive", {
    definition,
    changeSummary: "candidate",
    mutationId: "m-derive",
    expectedRevision: 0,
  });
  await call(tool, "validate", {
    ref: derived,
    mutationId: "m-validate",
    expectedRevision: 1,
  });
  await registry.recordTrial(
    {
      ref: derived,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
        environmentRevision: "env-1",
      },
      evidenceRefs: ["report:trial-1"],
      mutationId: "m-trial",
      expectedRevision: 2,
    },
    evidenceContext,
  );

  const published = await call(tool, "publish", {
    target: {
      type: "candidate",
      namespace: "fixture.game",
      skillId: "travel",
      candidateRevision: 1,
    },
    mutationId: "m-publish",
    expectedRevision: 3,
  });
  assert.equal(published.status, "completed");
  const view = await registry.getExact(derived, readContext);
  assert.equal(view.releases.length, 1);
  assert.equal(view.releases[0]?.status, "active");
});

async function storeCompletedExecution(
  store: Awaited<ReturnType<typeof fixture>>["materialStore"],
  ref: SkillRef,
  executionId: string,
  sessionId = toolContext.sessionId,
) {
  const gameVersion = { scheme: "fixture-build", value: "r1" };
  const definition = derivedDefinition(ref.skillId);
  const parsed = parseSkillIr(definition.execution.artifact.content);
  assert.ok(parsed.ok);
  const description = {
    format: "ludens.fixed-execution",
    schemaVersion: 1,
    root: ref,
    closureFingerprint: `sha256:${"a".repeat(64)}`,
    order: [ref, baseRef],
    nodes: [
      {
        ref, kind: "derived", gameVersionRequirement: definition.gameVersionRequirement,
        versionMatch: { status: "compatible" },
        derived: {
          artifactId: definition.execution.artifact.id,
          artifactVersion: definition.execution.artifact.version,
          irSchemaVersion: 1, ir: parsed.document, callSites: parsed.callSites, maxDepth: parsed.maxDepth,
        },
      },
      {
        ref: baseRef, kind: "base", gameVersionRequirement: baseDefinition.gameVersionRequirement,
        versionMatch: { status: "compatible" },
        base: {
          registrationId: "fixture-registration", providerId: "provider-1", providerRegistrationRevision: "1",
          contract: baseDefinition.execution.contract, bindingAvailability: "available",
          implementation: { implementationId: "fixture.move", implementationVersion: "1", bindingKey: "fixture.binding" },
        },
      },
    ],
    edges: [{ from: ref, to: baseRef }],
    inputs: {},
    environment: { actualGameVersion: gameVersion, environmentRevision: "env-1", allowedNamespaces: [ref.namespace] },
    authorization: { grantRef: "grant-1", requiredNamespaces: [ref.namespace], allowedNamespaces: [ref.namespace] },
    budget: {
      request: { closureNodes: 2, maxDepth: 1, maxCalls: 1, maxLoopIterations: 0, runtimeEnforcementRequired: true },
      granted: { budgetRef: "budget-1", maxClosureNodes: 2, maxDepth: 2, maxCalls: 1, maxLoopIterations: 1 },
    },
    validator: { validatorId: "validator-1", validatorVersion: "1" },
  } satisfies Omit<FixedExecutionDescription, "fingerprint">;
  const material = createExecutionMaterial({
    materialRef: `material-${executionId}`,
    sessionId,
    origin: { sessionId, turnId: "turn-1", runId: "run-1", toolCallId: "call-1" },
    description: { ...description, fingerprint: computeFixedDescriptionFingerprint(description) },
    binding: { portId: "fixture-port", scopeId: "fixture-scope" },
    environment: { adapterId: "fixture-adapter", gameVersion, environmentRevision: "env-1" },
    clock: () => Date.parse("2026-11-17T00:01:00.000Z"),
  });
  const created = await store.create(material);
  assert.equal(created.kind, "created");
  await store.update({
    ...material,
    executionId,
    version: 1,
    report: { ...material.report, executionId, status: "completed", completeness: "complete", output: { reached: true } },
  }, 0);
}

test("records a trial for the executed candidate even when a readable name resolves to an older release", async () => {
  const olderDefinition = derivedDefinition("travel");
  const olderRef = refOf(olderDefinition);
  const { registry, tool, materialStore } = await fixture(async (identifier) => {
    if (identifier === "travel") return olderRef;
    return identifier === "scan" ? scanRef : null;
  });
  const derived = await call(tool, "derive", { definition: olderDefinition, changeSummary: "Create travel candidate" });
  assert.equal(derived.status, "completed", derived.content);
  const validation = await call(tool, "validate", { ref: olderRef });
  assert.equal(validation.status, "completed", validation.content);
  await storeCompletedExecution(materialStore, olderRef, "original-trial");
  const promoted = await call(tool, "promote_after_trial", { executionId: "original-trial" });
  assert.equal(promoted.status, "completed", promoted.content);
  assert.equal((await registry.getExact(olderRef, readContext)).releases[0]?.status, "active");

  const definition = { ...olderDefinition, version: "1.0.1", description: "Revised travel." };
  const ref = refOf(definition);
  const revised = await call(tool, "revise", { definition, changeSummary: "Revise travel candidate" });
  assert.equal(revised.status, "completed", revised.content);

  const exact = `fixture.game/travel@1.0.1#${ref.contentHash}`;
  const identifiers = [undefined, "travel", "fixture.game/travel", "travel@1.0.1", "fixture.game/travel@1.0.1", exact];
  for (const [index, identifier] of identifiers.entries()) {
    const executionId = `trial-${index}`;
    await storeCompletedExecution(materialStore, ref, executionId);
    const result = await call(tool, "record_trial", {
      executionId: ` ${executionId} `,
      ...(identifier === undefined ? {} : { ref: ` ${identifier} ` }),
    });
    assert.equal(result.status, "completed", result.content);
    assert.equal(JSON.parse(result.content).outcome, "observed", result.content);
  }
  const candidate = await registry.getCandidate(ref.namespace, ref.skillId, 2, candidateContext);
  assert.equal(candidate.trialRecordIds.length, 6);
  assert.equal((await registry.getCandidate(olderRef.namespace, olderRef.skillId, 1, candidateContext)).trialRecordIds.length, 1);

  for (const [identifier, errorCode] of [
    ["unrelated", "invalid_input"],
    ["travel@2.0.0", "invalid_input"],
    ["scan", "binding_mismatch"],
  ]) {
    const unrelated = await call(tool, "record_trial", { ref: identifier, executionId: "trial-0" });
    assert.equal(unrelated.metadata?.errorCode, errorCode, identifier);
  }
  const invalidRef = await call(tool, "record_trial", { ref: {}, executionId: "trial-0" });
  assert.equal(invalidRef.metadata?.errorCode, "invalid_input");
});

test("evidence operations explain missing execution IDs when the ref is omitted", async () => {
  const { tool } = await fixture();
  for (const op of ["record_trial", "promote_after_trial", "record_usage"]) {
    const missing = await call(tool, op, { executionId: " missing " });
    assert.equal(missing.metadata?.errorCode, "execution_not_found", op);
    assert.equal(missing.content, 'execution "missing" was not found in material store; pass an executionId from this session or an exact SkillRef', op);
    for (const payload of [{}, { executionId: "  " }]) {
      const invalid = await call(tool, op, payload);
      assert.equal(invalid.metadata?.errorCode, "invalid_input", op);
    }
  }
});

test("promotion reuses only observed evidence for the exact trial execution", async (t) => {
  for (const [label, priorOutcome, sameExecution] of [
    ["automatic observed evidence", "observed", true],
    ["unobserved evidence for this execution", "inconclusive", true],
    ["observed evidence for a different execution", "observed", false],
  ] as const) {
    await t.test(label, async () => {
      const { registry, tool, materialStore } = await fixture(async () => null);
      const definition = derivedDefinition("travel");
      const ref = refOf(definition);
      const derived = await call(tool, "derive", { definition, changeSummary: "Create travel candidate" });
      assert.equal(derived.status, "completed", derived.content);
      const validation = await call(tool, "validate", { ref });
      assert.equal(validation.status, "completed", validation.content);
      const prior = await registry.recordTrial({
        ref, outcome: priorOutcome, mutationId: "auto-trial", expectedRevision: 2,
        environment: { gameVersion: { scheme: "fixture-build", value: "r1" }, environmentRevision: "env-1" },
        evidenceRefs: [sameExecution ? "execution:material-trial" : "execution:material-earlier"],
      }, evidenceContext);
      await storeCompletedExecution(materialStore, ref, "trial");

      if (priorOutcome === "observed" && sameExecution) {
        assert.ok(tool);
        const unauthorized = await tool.handler({
          op: "promote_after_trial",
          payload: { executionId: "trial", sessionId: toolContext.sessionId },
        }, { ...toolContext, sessionId: "other-session" });
        assert.equal(unauthorized.metadata?.errorCode, "binding_mismatch");
        assert.deepEqual((await registry.getExact(ref, readContext)).releases, []);
      }

      const promoted = await call(tool, "promote_after_trial", {
        executionId: "trial",
        ...(sameExecution ? {} : { ref: "travel" }),
      });
      assert.equal(promoted.status, "completed", promoted.content);
      const { promoted: published, trial } = JSON.parse(promoted.content);
      assert.equal(published, true);
      assert.equal(trial.outcome, "observed");
      const candidate = await registry.getCandidate(ref.namespace, ref.skillId, 1, candidateContext);
      const view = await registry.getExact(ref, readContext);
      assert.equal(view.releases[0]?.status, "active");
      if (priorOutcome === "observed" && sameExecution) {
        assert.equal(trial.recordId, prior.recordIds[0]);
        assert.deepEqual(candidate.trialRecordIds, prior.recordIds);
      } else {
        assert.notEqual(trial.recordId, prior.recordIds[0]);
        assert.equal(candidate.trialRecordIds.length, 2);
      }
    });
  }
});

test("records release usage by execution ID alone only for an active release", async () => {
  const { registry, tool, materialStore } = await fixture(async () => null);
  const definition = derivedDefinition("travel");
  const ref = refOf(definition);
  const derived = await call(tool, "derive", { definition, changeSummary: "Create travel candidate" });
  assert.equal(derived.status, "completed", derived.content);
  const validated = await call(tool, "validate", { ref });
  assert.equal(validated.status, "completed", validated.content);
  await storeCompletedExecution(materialStore, ref, "trial");
  const unreleased = await call(tool, "record_usage", { executionId: "trial" });
  assert.equal(unreleased.metadata?.errorCode, "invalid_input");
  const promoted = await call(tool, "promote_after_trial", { ref, executionId: "trial" });
  assert.equal(promoted.status, "completed", promoted.content);
  const [release] = (await registry.getExact(ref, readContext)).releases;
  assert.ok(release);

  for (const [index, identifier] of [undefined, "travel"].entries()) {
    const executionId = `usage-${index}`;
    await storeCompletedExecution(materialStore, ref, executionId);
    const result = await call(tool, "record_usage", {
      executionId,
      ...(identifier === undefined ? {} : { ref: identifier, releaseId: release.releaseId }),
    });
    assert.equal(result.status, "completed", result.content);
    const usage = JSON.parse(result.content);
    assert.equal(usage.recorded, true);
    const evidence = await registry.getEvidenceRecord(usage.recordId, readContext);
    assert.ok(evidence && "usageId" in evidence);
    assert.equal(evidence.releaseId, release.releaseId);
    assert.equal(evidence.executionId, executionId);
  }

  const deprecated = await call(tool, "deprecate", { ref, reason: "Replaced travel skill." });
  assert.equal(deprecated.status, "completed", deprecated.content);
  assert.equal((await registry.getExact(ref, readContext)).releases[0]?.status, "deprecated");
  await storeCompletedExecution(materialStore, ref, "historical-usage");
  const omittedRelease = await call(tool, "record_usage", { executionId: "historical-usage" });
  assert.equal(omittedRelease.metadata?.errorCode, "invalid_input", omittedRelease.content);
  const explicitRelease = await call(tool, "record_usage", {
    executionId: "historical-usage", releaseId: release.releaseId,
  });
  assert.equal(explicitRelease.status, "completed", explicitRelease.content);
  assert.equal(JSON.parse(explicitRelease.content).recorded, true);
});

test("rejects invalid usage release IDs before looking up execution evidence", async () => {
  const { tool } = await fixture();
  for (const releaseId of [42, null, "", "  "]) {
    const result = await call(tool, "record_usage", { executionId: "missing", releaseId });
    assert.equal(result.metadata?.errorCode, "invalid_input", JSON.stringify(releaseId));
    assert.match(result.content, /releaseId must be a non-empty string/);
  }
});

test("publish and lifecycle assessments are facts, and lifecycle requires a reason", async () => {
  const { registry, tool } = await fixture();
  const assessment = await call(tool, "assess_publish", {
    target: "candidate",
    candidateRevision: 1,
    currentCandidateHead: 2,
    hasPassedValidation: true,
    hasObservedTrial: true,
    dependencyRefs: [baseRef],
  });
  assert.equal(assessment.status, "completed");
  assert.equal(
    (JSON.parse(assessment.content) as { suppliedGatesSatisfied: boolean }).suppliedGatesSatisfied,
    false,
  );

  const retirement = await call(tool, "assess_retirement", {
    source: baseRef,
    replacement: refOf(derivedDefinition("travel-unified")),
    explicitRequest: false,
    replacementPublished: false,
    replacementHasPassedValidation: false,
    replacementHasObservedTrial: false,
    dependentRefs: [],
    replacementLineageSources: [baseRef],
    sourceStillHasIndependentUse: false,
    sourceHasPublishedRelease: true,
    historicalExecutionRefs: [],
  });
  assert.equal(retirement.status, "completed");
  assert.ok(
    (JSON.parse(retirement.content) as { blockers: string[] }).blockers.includes(
      "explicit_request_required",
    ),
  );

  const missingReason = await call(tool, "disable", {
    ref: baseRef,
    mutationId: "m-disable",
    expectedRevision: 1,
  });
  assert.equal(missingReason.status, "failed");
  assert.equal(
    (missingReason.metadata as { errorCode?: string }).errorCode,
    "invalid_input",
  );

  const before = await registry.getCatalogRevision(readContext);
  const unknown = await call(tool, "evolve_everything", {});
  assert.equal(unknown.status, "failed");
  assert.equal(
    (unknown.metadata as { errorCode?: string }).errorCode,
    "invalid_input",
  );
  assert.equal(await registry.getCatalogRevision(readContext), before);
});

test("argument validation and failed operations return bounded failures", async () => {
  const { tool, registry } = await fixture();
  assert.ok(tool !== undefined);
  assert.equal(tool.validateArguments?.({ op: "unknown", payload: {} }, tool).length, 1);
  assert.equal(tool.validateArguments?.({ op: "inspect", payload: "x" }, tool).length, 1);
  assert.deepEqual(
    tool.validateArguments?.({ op: "inspect", payload: {} }, tool),
    [],
  );

  const cases: readonly {
    readonly caseId: string;
    readonly op: string;
    readonly payload: Record<string, unknown>;
    readonly errorCode: string;
  }[] = [
    {
      caseId: "array payload",
      op: "inspect",
      payload: [] as never,
      errorCode: "invalid_input",
    },
    {
      caseId: "null payload",
      op: "inspect",
      payload: null as never,
      errorCode: "invalid_input",
    },
    {
      caseId: "missing payload",
      op: "inspect",
      payload: {},
      errorCode: "invalid_input",
    },
    {
      caseId: "invalid declared hints",
      op: "inspect",
      payload: { ref: baseRef, declared: { autoRun: true } },
      errorCode: "invalid_input",
    },
    {
      caseId: "agent-supplied interactions",
      op: "conflict",
      payload: {
        subjects: [baseRef, scanRef],
        interactions: [],
      },
      errorCode: "invalid_input",
    },
    {
      caseId: "missing usage execution",
      op: "record_usage",
      payload: {
        executionId: "missing",
        sessionId: "session-1",
        binding: { portId: "p", scopeId: "s" },
        ref: baseRef,
        releaseId: "release:missing",
        mutationId: "m-record-usage-missing",
        expectedRevision: 1,
      },
      errorCode: "execution_not_found",
    },
    {
      caseId: "missing execution",
      op: "record_trial",
      payload: {
        executionId: "missing",
        sessionId: "session-1",
        binding: { portId: "p", scopeId: "s" },
        ref: baseRef,
        mutationId: "m-record-missing",
        expectedRevision: 1,
      },
      errorCode: "execution_not_found",
    },
    {
      caseId: "unknown skill validation",
      op: "validate",
      payload: {
        ref: { ...baseRef, skillId: "unknown" },
        mutationId: "m-validate-unknown",
        expectedRevision: 0,
      },
      errorCode: "not_found",
    },
    {
      caseId: "invalid publish assessment",
      op: "assess_publish",
      payload: {},
      errorCode: "invalid_input",
    },
    {
      caseId: "too many lifecycle evidence refs",
      op: "disable",
      payload: {
        ref: baseRef,
        reason: "maintenance",
        evidenceRefs: Array.from({ length: 33 }, (_, i) => `r${i}`),
        mutationId: "m-disable-many-refs",
        expectedRevision: 1,
      },
      errorCode: "invalid_input",
    },
    {
      caseId: "invalid retirement assessment",
      op: "assess_retirement",
      payload: {},
      errorCode: "invalid_input",
    },
  ];
  const nonString = await tool.handler(
    { op: 1, payload: {} },
    toolContext,
  );
  assert.equal(nonString.status, "failed");
  assert.equal(
    (nonString.metadata as { errorCode?: string }).errorCode,
    "invalid_input",
  );

  for (const { caseId, op, payload, errorCode } of cases) {
    const result = await call(tool, op, payload);
    assert.equal(result.status, "failed", caseId);
    assert.equal(
      (result.metadata as { errorCode?: string }).errorCode,
      errorCode,
      caseId,
    );
  }
  const before = await registry.getCatalogRevision(readContext);
  assert.ok(before > 0);
});

test("revise performs one explicit candidate revision", async () => {
  const { registry, tool } = await fixture();
  await call(tool, "derive", {
    definition: derivedDefinition("travel"),
    changeSummary: "initial",
    mutationId: "m-derive-revise",
    expectedRevision: 0,
  });
  const revision = await call(tool, "revise", {
    namespace: "fixture.game",
    skillId: "travel",
    candidateRevision: 1,
    definition: {
      ...derivedDefinition("travel"),
      version: "1.0.1",
      description: "Revised travel.",
    },
    changeSummary: "revise once",
    mutationId: "m-revise-op",
    expectedRevision: 1,
  });
  assert.equal(revision.status, "completed");
  const view = await registry.getCandidate(
    "fixture.game",
    "travel",
    2,
    candidateContext,
  );
  assert.equal(view.status, "open");
});

test("each lifecycle operation is separate and permission-scoped", async () => {
  const deprecated = await fixture();
  await deprecated.registry.recordValidation(
    {
      ref: baseRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-base-validation",
      expectedRevision: 1,
    },
    evidenceContext,
  );
  await deprecated.registry.publish(
    {
      target: { type: "base", ref: baseRef },
      mutationId: "m-base-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );
  const deprecate = await call(deprecated.tool, "deprecate", {
    ref: baseRef,
    reason: "replaced",
    evidenceRefs: ["report:retirement-assessment"],
    mutationId: "m-deprecate",
    expectedRevision: 3,
  });
  assert.equal(deprecate.status, "completed");
  const view = await deprecated.registry.getExact(baseRef, readContext);
  const lifecycle = view.lifecycle.find(
    (record) => record.operation === "deprecate",
  );
  assert.deepEqual(lifecycle?.evidenceRefs, [
    "report:retirement-assessment",
  ]);

  const disabled = await fixture();
  const disable = await call(disabled.tool, "disable", {
    ref: baseRef,
    reason: "maintenance",
    mutationId: "m-disable-op",
    expectedRevision: 1,
  });
  assert.equal(disable.status, "completed");

  const revoked = await fixture();
  const revoke = await call(revoked.tool, "revoke", {
    ref: baseRef,
    reason: "provider trust withdrawn",
    mutationId: "m-revoke-op",
    expectedRevision: 1,
  });
  assert.equal(revoke.status, "completed");
});


test("compare is available and oversized results are marked truncated", async () => {
  const { tool } = await fixture();
  const withDeclared = await call(tool, "inspect", {
    ref: baseRef,
    declared: { applicability: ["blocked"] },
  });
  assert.equal(withDeclared.status, "completed");

  const comparison = await call(tool, "compare", {
    subjects: [{ ref: baseRef }, { ref: scanRef }],
  });
  assert.equal(comparison.status, "completed");
  const parsed = JSON.parse(comparison.content) as {
    differences: unknown[];
    comparable: boolean;
  };
  assert.ok(Array.isArray(parsed.differences));
  assert.equal(parsed.comparable, false);

  const derived = {
    ...derivedDefinition("long-description"),
    description: "x".repeat(17_000),
  };
  await call(tool, "derive", {
    definition: derived,
    changeSummary: "long description candidate",
    mutationId: "m-long",
    expectedRevision: 0,
  });
  const inspected = await call(tool, "inspect", {
    ref: refOf(derived),
  });
  assert.equal(inspected.status, "completed");
  assert.equal(
    (inspected.metadata as { truncated?: boolean }).truncated,
    true,
  );
  const envelope = JSON.parse(inspected.content) as {
    truncated: boolean;
    preview: string;
  };
  assert.equal(envelope.truncated, true);
  assert.equal(typeof envelope.preview, "string");
});


test("an unexpected reader failure is reported without leaking details", async () => {
  const { registry } = await fixture();
  const [tool] = createSkillManagementTools({
    registry,
    reader: {
      getExact: async () => {
        throw new Error("reader exploded");
      },
    },
    evidenceReader: { getEvidenceRecord: async () => null },
    validator: {
      validate: async () => {
        throw new Error("validator exploded");
      },
    },
    materialStore: createInMemoryExecutionMaterialStore(),
    resolveOutputContract: async () => ({
      type: "object",
      fields: {},
      additional: true,
    }),
    contexts: {
      candidate: candidateContext,
      evidence: evidenceContext,
      publish: publisherContext,
      lifecycle: lifecycleContext,
    },
    allowedDerivedFormats: ["ludens.skill-js", "ludens.skill-ir"],
  });
  assert.ok(tool !== undefined);
  const result = await tool.handler(
    { op: "inspect", payload: { ref: baseRef } },
    toolContext,
  );
  assert.equal(result.status, "failed");
  assert.equal(
    (result.metadata as { errorCode?: string }).errorCode,
    "internal_error",
  );
});


test("trusted tool limits cap caller-requested analysis bounds", async () => {
  const { registry } = await fixture();
  const [tool] = createSkillManagementTools({
    registry,
    reader: { getExact: (ref) => registry.getExact(ref, readContext) },
    evidenceReader: {
      getEvidenceRecord: (id) => registry.getEvidenceRecord(id, readContext),
    },
    validator: {
      validate: async (ref) => ({
        status: "valid",
        root: ref,
        contentHash: ref.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [] as [],
        dependencyRefs: [] as [],
        analysis: {} as never,
      }),
    },
    materialStore: createInMemoryExecutionMaterialStore(),
    resolveOutputContract: async () => ({
      type: "object",
      fields: {},
      additional: true,
    }),
    contexts: {
      candidate: candidateContext,
      evidence: evidenceContext,
      publish: publisherContext,
      lifecycle: lifecycleContext,
    },
    limits: { maxSubjects: 1 },
  });
  assert.ok(tool !== undefined);
  const result = await tool.handler(
    {
      op: "conflict",
      payload: {
        subjects: [baseRef, scanRef],
        limits: { maxSubjects: 16 },
      },
    },
    toolContext,
  );
  assert.equal(result.status, "failed");
  assert.equal(
    (result.metadata as { errorCode?: string }).errorCode,
    "invalid_input",
  );
});

test("record_trial uses the tool-context session, not the payload session", async () => {
  const { registry } = await fixture();
  const store = {
    async findByExecutionId() {
      return { sessionId: "other-session" } as never;
    },
  } as never;
  const [tool] = createSkillManagementTools({
    registry,
    reader: { getExact: (ref) => registry.getExact(ref, readContext) },
    evidenceReader: {
      getEvidenceRecord: (id) => registry.getEvidenceRecord(id, readContext),
    },
    validator: {
      validate: async (ref) => ({
        status: "valid",
        root: ref,
        contentHash: ref.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [] as [],
        dependencyRefs: [] as [],
        analysis: {} as never,
      }),
    },
    materialStore: store,
    resolveOutputContract: async () => ({
      type: "object",
      fields: {},
      additional: true,
    }),
    contexts: {
      candidate: candidateContext,
      evidence: evidenceContext,
      publish: publisherContext,
      lifecycle: lifecycleContext,
    },
    allowedDerivedFormats: ["ludens.skill-js", "ludens.skill-ir"],
  });
  assert.ok(tool !== undefined);
  const result = await tool.handler(
    {
      op: "record_trial",
      payload: {
        executionId: "execution-1",
        sessionId: "other-session",
        binding: { portId: "p", scopeId: "s" },
        ref: baseRef,
        mutationId: "m-cross-session",
        expectedRevision: 1,
      },
    },
    toolContext,
  );
  assert.equal(result.status, "failed");
  assert.equal(
    (result.metadata as { errorCode?: string }).errorCode,
    "binding_mismatch",
  );
});

test("skill__manage auto-resolves revisions across derive/revise/publish(candidate), fails closed on dual inputSchema or blank mutationId, and appends authoringGuideHint", async () => {
  const { registry, tool } = await fixture();
  const [hintedTool] = createSkillManagementTools({
    registry,
    reader: { getExact: (ref) => registry.getExact(ref, readContext) },
    evidenceReader: {
      getEvidenceRecord: (id) => registry.getEvidenceRecord(id, readContext),
    },
    validator: {
      validate: async (ref) => ({
        status: "valid",
        root: ref,
        contentHash: ref.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [] as [],
        dependencyRefs: [] as [],
        analysis: {} as never,
      }),
    },
    materialStore: { async findByExecutionId() { return null; } } as never,
    resolveOutputContract: async () => ({
      type: "object",
      fields: {},
      additional: true,
    }),
    contexts: {
      candidate: candidateContext,
      evidence: evidenceContext,
      publish: publisherContext,
      lifecycle: lifecycleContext,
    },
    authoringGuideHint: "Read custom guide via test_guide.",
  });
  assert.ok(hintedTool!.description.includes("Read custom guide via test_guide."));
  assert.ok(!tool.description.includes("skill-authoring-guide"));

  // Blank explicit mutationId fails closed.
  const blankMutation = await call(tool, "derive", {
    definition: derivedDefinition("blank-mut"),
    changeSummary: "blank mutationId",
    mutationId: "   ",
  });
  assert.equal(blankMutation.status, "failed");
  assert.equal(
    (blankMutation.metadata as { errorCode?: string }).errorCode,
    "invalid_input",
  );

  // Dual inputSchema on definition and IR fails closed.
  const baseDef = derivedDefinition("dual-schema");
  const baseArtifact =
    baseDef.execution.type === "derived"
      ? JSON.parse(baseDef.execution.artifact.content) as Record<string, unknown>
      : {};
  const dualSchemaRes = await call(tool, "derive", {
    definition: {
      ...baseDef,
      inputSchema: { type: "object", fields: { a: { type: "string" } }, additional: false },
      execution: {
        type: "derived",
        artifact: {
          id: "dual-ir",
          version: "1",
          content: JSON.stringify({
            ...baseArtifact,
            inputSchema: { type: "object", fields: { b: { type: "number" } }, additional: false },
          }),
        },
      },
    },
    changeSummary: "conflicting schemas",
  });
  assert.equal(dualSchemaRes.status, "failed");
  assert.equal(
    (dualSchemaRes.metadata as { errorCode?: string }).errorCode,
    "invalid_input",
  );

  // derive (rev 0 -> 1) -> revise with inputSchema (auto-resolves rev 1 -> 2) -> validate (auto rev 2 -> 3) -> trial -> publish({ target: { type: "candidate", ... } }) without expectedRevision (auto rev 4 -> 5).
  const initialDef = derivedDefinition("auto-rev");
  const deriveRes = await call(tool, "derive", {
    definition: initialDef,
    changeSummary: "initial candidate",
  });
  assert.equal(deriveRes.status, "completed");

  const revisedDef = {
    ...initialDef,
    version: "1.0.1",
    description: "Revised with inline inputSchema",
  };
  const reviseRes = await call(tool, "revise", {
    namespace: "fixture.game",
    skillId: "auto-rev",
    candidateRevision: 1,
    definition: {
      ...revisedDef,
      inputSchema: {
        type: "object",
        fields: { target: { type: "string" } },
        additional: false,
      },
    },
    changeSummary: "revise candidate with inputSchema",
  });
  assert.equal(reviseRes.status, "completed");
  const revisedRef = (
    JSON.parse(reviseRes.content) as { outcome: { ref: SkillRef } }
  ).outcome.ref;

  const validateRes = await call(tool, "validate", { ref: revisedRef });
  assert.equal(validateRes.status, "completed");

  const viewBeforeTrial = await registry.getExact(revisedRef, readContext);
  await registry.recordTrial(
    {
      ref: revisedRef,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
        environmentRevision: "env-1",
      },
      evidenceRefs: ["report:trial-auto"],
      mutationId: "m-trial-auto",
      expectedRevision: viewBeforeTrial.aggregateRevision,
    },
    evidenceContext,
  );

  // Canonical candidate publish target with omitted expectedRevision & mutationId.
  const publishRes = await call(tool, "publish", {
    target: {
      type: "candidate",
      namespace: "fixture.game",
      skillId: "auto-rev",
      candidateRevision: 2,
    },
  });
  assert.equal(publishRes.status, "completed");
  const publishedView = await registry.getExact(revisedRef, readContext);
  assert.equal(publishedView.releases[0]?.status, "active");
});

test("skill__manage defaults omitted namespace in single-namespace sessions and rejects unauthorized namespaces fail-closed", async () => {
  const { registry } = await fixture();
  const scopedCandidateContext = {
    ...candidateContext,
    readableNamespaces: ["fixture.game"],
  };
  const [scopedTool] = createSkillManagementTools({
    registry,
    reader: { getExact: (ref) => registry.getExact(ref, readContext) },
    evidenceReader: {
      getEvidenceRecord: (id) => registry.getEvidenceRecord(id, readContext),
    },
    validator: {
      validate: async (ref) => ({
        status: "valid",
        root: ref,
        contentHash: ref.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [] as [],
        dependencyRefs: [] as [],
        analysis: {} as never,
      }),
    },
    materialStore: createInMemoryExecutionMaterialStore(),
    resolveOutputContract: async () => ({
      type: "object",
      fields: {},
      additional: true,
    }),
    contexts: {
      candidate: scopedCandidateContext,
      evidence: evidenceContext,
      publish: publisherContext,
      lifecycle: lifecycleContext,
    },
    allowedDerivedFormats: ["ludens.skill-js", "ludens.skill-ir"],
  });
  assert.ok(scopedTool !== undefined);

  // 1. Unauthorized namespace is rejected immediately before creating an unreadable candidate.
  const wrongNsDef = {
    ...derivedDefinition("wrong-ns"),
    namespace: "invented.ns",
  };
  const wrongNsRes = await call(scopedTool, "derive", {
    definition: wrongNsDef,
    changeSummary: "attempt unauthorized namespace",
  });
  assert.equal(wrongNsRes.status, "failed");
  assert.equal(
    (wrongNsRes.metadata as { errorCode?: string }).errorCode,
    "invalid_input",
  );
  assert.match(wrongNsRes.content, /invented\.ns/);
  assert.match(wrongNsRes.content, /fixture\.game/);

  // 2. Omitted namespace defaults to the single authorized session namespace.
  const { namespace: _omitted, ...omittedNsDef } = derivedDefinition("default-ns");
  const defaultNsRes = await call(scopedTool, "derive", {
    definition: omittedNsDef,
    changeSummary: "omit namespace in single-namespace session",
  });
  assert.equal(defaultNsRes.status, "completed", defaultNsRes.content);
  const createdRef = (
    JSON.parse(defaultNsRes.content) as { outcome: { ref: SkillRef } }
  ).outcome.ref;
  assert.equal(createdRef.namespace, "fixture.game");
});

test("skill__manage revise auto-resolves namespace, skillId, candidateRevision, and expectedRevision, and gives version-bump guidance on identity_conflict", async () => {
  const { registry, tool } = await fixture();

  const baseDerived = derivedDefinition("auto-revise");
  const withVersion = (version: string, description: string) => ({
    ...baseDerived,
    version,
    description,
    execution: {
      ...baseDerived.execution,
      artifact: {
        ...baseDerived.execution.artifact,
        version,
      },
    },
  });

  const v1 = withVersion("1.0.0", "Initial v1.0.0 candidate.");
  const deriveRes = await call(tool, "derive", {
    definition: v1,
    changeSummary: "initial v1.0.0 candidate",
  });
  assert.equal(deriveRes.status, "completed", deriveRes.content);

  // 1. Revising with different content at the same version reports identity_conflict with version-bump hint.
  const sameVersionRes = await call(tool, "revise", {
    changeSummary: "edit without bumping version",
    definition: withVersion("1.0.0", "Updated description without version bump."),
  });
  assert.equal(sameVersionRes.status, "failed");
  assert.equal(
    (sameVersionRes.metadata as { errorCode?: string }).errorCode,
    "identity_conflict",
  );
  assert.match(sameVersionRes.content, /definition\.version/);

  // 2. Revising with bumped version 1.0.1 omitting namespace, skillId, candidateRevision, mutationId, expectedRevision succeeds.
  const v2 = withVersion("1.0.1", "Revised v1.0.1 candidate.");
  const revise1Res = await call(tool, "revise", {
    changeSummary: "bump to 1.0.1",
    definition: v2,
  });
  assert.equal(revise1Res.status, "completed", revise1Res.content);
  const revise1Ref = (
    JSON.parse(revise1Res.content) as { outcome: { ref: SkillRef } }
  ).outcome.ref;
  assert.equal(revise1Ref.version, "1.0.1");
  const cand2 = await registry.getCandidate(
    "fixture.game",
    "auto-revise",
    2,
    candidateContext,
  );
  assert.equal(cand2.status, "open");

  // 3. A second consecutive revise omitting candidateRevision auto-resolves head revision 2 -> 3.
  const v3 = withVersion("1.0.2", "Revised v1.0.2 candidate.");
  const revise2Res = await call(tool, "revise", {
    changeSummary: "bump to 1.0.2",
    definition: v3,
  });
  assert.equal(revise2Res.status, "completed", revise2Res.content);
  const revise2Ref = (
    JSON.parse(revise2Res.content) as { outcome: { ref: SkillRef } }
  ).outcome.ref;
  assert.equal(revise2Ref.version, "1.0.2");
  const cand3 = await registry.getCandidate(
    "fixture.game",
    "auto-revise",
    3,
    candidateContext,
  );
  assert.equal(cand3.status, "open");

  // 4. Revising a nonexistent skill omitting candidateRevision fails closed.
  const missingRes = await call(tool, "revise", {
    changeSummary: "no prior candidate",
    definition: derivedDefinition("never-derived"),
  });
  assert.equal(missingRes.status, "failed");
});

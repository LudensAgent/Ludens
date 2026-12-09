import assert from "node:assert/strict";
import test from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  computeFixedDescriptionFingerprint,
  type FixedExecutionDescription,
} from "@ludensagent/capabilities/resolution/fixed-description";
import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import {
  computeContentHash,
  createSkillRegistry,
  type RegistryContext,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type { SkillDataSchema } from "@ludensagent/capabilities/evolution";
import type {
  BaseImplementationIdentity,
  ExecutionMaterial,
  ExecutionReport,
} from "@ludensagent/execution";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
} from "@ludensagent/execution";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import {
  createSkillEvidenceRecorder,
} from "@ludensagent/core/skill-management";

const MOVE_SCHEMA: SkillDataSchema = {
  type: "object",
  fields: { moved: { type: "boolean" } },
  additional: false,
};

const SESSION = "session-1";
const EXECUTION = "execution-1";
const BINDING = { portId: "port-1", scopeId: "scope-1" };
const IMPLEMENTATION: BaseImplementationIdentity = {
  registrationId: "reg-1",
  providerRegistrationRevision: "rev-1",
  bindingKey: "binding.move",
  implementationId: "impl.move",
  implementationVersion: "1.0.0",
};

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

const REF: SkillRef = {
  namespace: baseDefinition.namespace,
  skillId: baseDefinition.skillId,
  version: baseDefinition.version,
  contentHash: computeContentHash(baseDefinition),
};

function fixedDescription(): FixedExecutionDescription {
  const body = {
    format: "ludens.fixed-execution" as const,
    schemaVersion: 1 as const,
    root: REF,
    closureFingerprint: `sha256:${"b".repeat(64)}`,
    order: [REF],
    nodes: [
      {
        ref: REF,
        kind: "base" as const,
        gameVersionRequirement: baseDefinition.gameVersionRequirement,
        versionMatch: { status: "compatible" as const },
        base: {
          registrationId: IMPLEMENTATION.registrationId,
          providerId: "provider-1",
          providerRegistrationRevision: IMPLEMENTATION.providerRegistrationRevision,
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            bindingKey: IMPLEMENTATION.bindingKey,
            implementationId: IMPLEMENTATION.implementationId,
            implementationVersion: IMPLEMENTATION.implementationVersion,
          },
          bindingAvailability: "available" as const,
        },
      },
    ],
    edges: [],
    inputs: {},
    environment: {
      actualGameVersion: { scheme: "fixture-build", value: "r1" },
      environmentRevision: "env-r1",
      allowedNamespaces: ["fixture.game"],
    },
    authorization: {
      grantRef: "grant-1",
      requiredNamespaces: ["fixture.game"],
      allowedNamespaces: ["fixture.game"],
    },
    budget: {
      request: {
        closureNodes: 1,
        maxDepth: 0,
        maxCalls: 0,
        maxLoopIterations: 0,
        runtimeEnforcementRequired: false,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
      },
    },
    validator: { validatorId: "validator.test", validatorVersion: "1" },
  };
  return { ...body, fingerprint: computeFixedDescriptionFingerprint(body) };
}

function completedReport(
  material: ExecutionMaterial,
  overrides: Partial<ExecutionReport> = {},
): ExecutionReport {
  return {
    ...material.report,
    executionId: EXECUTION,
    status: "completed",
    endedAt: 2_000,
    completeness: "complete",
    output: { moved: true },
    evidenceRefs: ["l4:evidence:1"],
    calls: [
      {
        path: "root",
        callId: "call-1",
        ref: REF,
        kind: "base",
        status: "completed",
        summary: "moved",
        observedAt: 1_500,
        evidence: [
          { ref: "l4:evidence:1", kind: "observation", observedAt: 1_500 },
        ],
        consumedEffects: [],
      },
    ],
    ...overrides,
  };
}

const publisherContext: RegistryContext = {
  actorId: "publisher-1",
  source: "fixture",
  permissions: ["registry.read", "registry.publish"],
};

const context: RegistryContext = {
  actorId: "evidence-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.evidence.usage",
  ],
  providerId: "provider-1",
};

async function fixture(
  options: {
    readonly report?: (material: ExecutionMaterial) => ExecutionReport;
    readonly executionId?: string;
    readonly outputSchema?: SkillDataSchema | null;
  } = {},
) {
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
      providerRegistrationRevision: "rev-1",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: {
        implementationId: IMPLEMENTATION.implementationId,
        implementationVersion: IMPLEMENTATION.implementationVersion,
        bindingKey: IMPLEMENTATION.bindingKey,
      },
      mutationId: "m-base",
      expectedRevision: 0,
    },
    context,
  );

  const store = createInMemoryExecutionMaterialStore();
  const material = createExecutionMaterial({
    materialRef: "material-1",
    sessionId: SESSION,
    origin: {
      sessionId: SESSION,
      turnId: "turn-1",
      runId: "run-1",
      toolCallId: "call-1",
    },
    description: fixedDescription(),
    binding: BINDING,
    environment: {
      adapterId: "adapter.fixture",
      gameVersion: { scheme: "fixture-build", value: "r1" },
      environmentRevision: "env-r1",
    },
    clock: () => 1_000,
  });
  const created = await store.create(material);
  assert.equal(created.kind, "created");
  const executionId = options.executionId ?? EXECUTION;
  await store.update(
    {
      ...created.material,
      executionId,
      version: 1,
      report:
        options.report?.(created.material) ??
        completedReport(created.material, { executionId }),
    },
    0,
  );
  const recorder = createSkillEvidenceRecorder({
    registry,
    materialStore: store,
    resolveOutputContract: async () =>
      options.outputSchema === undefined
        ? MOVE_SCHEMA
        : options.outputSchema,
  });
  return { registry, store, recorder, executionId };
}

test("a base Skill without literal expectations is not observed", async () => {
  const { recorder } = await fixture();
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-base",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(result.recorded, true);
  assert.equal(result.recorded && result.outcome, "inconclusive");
});

test("output contract mismatches fail and an unavailable verifier is inconclusive", async () => {
  const mismatch = await fixture({
    report: (material) =>
      completedReport(material, { output: { moved: "yes" } }),
  });
  const failed = await mismatch.recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-contract-failed",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(failed.recorded, true);
  assert.equal(failed.recorded && failed.outcome, "failed");

  const unavailable = await fixture({ outputSchema: null });
  const inconclusive = await unavailable.recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-unavailable",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(inconclusive.recorded, true);
  assert.equal(inconclusive.recorded && inconclusive.outcome, "inconclusive");
});

test("provenance mismatches fail closed instead of recording evidence", async () => {
  const { recorder } = await fixture();
  const cases: readonly {
    readonly caseId: string;
    readonly input: Parameters<typeof recorder.recordTrial>[0];
  }[] = [
    {
      caseId: "session",
      input: {
        executionId: EXECUTION,
        sessionId: "other-session",
        binding: BINDING,
        ref: REF,
        mutationId: "m-session",
        expectedRevision: 1,
      },
    },
    {
      caseId: "binding",
      input: {
        executionId: EXECUTION,
        sessionId: SESSION,
        binding: { portId: "other-port", scopeId: "scope-1" },
        ref: REF,
        mutationId: "m-binding",
        expectedRevision: 1,
      },
    },
    {
      caseId: "ref",
      input: {
        executionId: EXECUTION,
        sessionId: SESSION,
        binding: BINDING,
        ref: { ...REF, contentHash: `sha256:${"f".repeat(64)}` },
        mutationId: "m-ref",
        expectedRevision: 1,
      },
    },
    {
      caseId: "missing execution",
      input: {
        executionId: "missing",
        sessionId: SESSION,
        binding: BINDING,
        ref: REF,
        mutationId: "m-missing",
        expectedRevision: 1,
      },
    },
  ];

  for (const { caseId, input } of cases) {
    await assert.rejects(
      () => recorder.recordTrial(input, context),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError, `${caseId}: ExecutionError`);
        assert.ok(
          error.code === "binding_mismatch" ||
            error.code === "execution_not_found",
          `${caseId}: code ${error.code}`,
        );
        return true;
      },
      caseId,
    );
  }
});

test("a non-terminal execution is not recorded as a trial", async () => {
  const { recorder } = await fixture({
    report: (material) => {
      const {
        endedAt: _endedAt,
        output: _output,
        error: _error,
        stopReason: _stopReason,
        ...running
      } = completedReport(material);
      return { ...running, status: "running", completeness: "partial" };
    },
  });
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-running",
      expectedRevision: 1,
    },
    context,
  );
  assert.deepEqual(result, {
    recorded: false,
    reason: "execution_not_terminal",
  });
});

test("trial mutation replays are idempotent", async () => {
  const { recorder } = await fixture();
  const input = {
    executionId: EXECUTION,
    sessionId: SESSION,
    binding: BINDING,
    ref: REF,
    mutationId: "m-trial-replay",
    expectedRevision: 1,
  };
  const first = await recorder.recordTrial(input, context);
  const second = await recorder.recordTrial(input, context);
  assert.deepEqual(second, first);
});

test("usage is recorded only for an exact release and execution", async () => {
  const { recorder, registry } = await fixture();
  const usage = await recorder.recordUsage(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      releaseId: "release:missing",
      mutationId: "m-usage-missing",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(usage.recorded, false);
  assert.equal(usage.recorded === false && usage.reason, "release_not_found");

  const view = await registry.getExact(REF, context);
  assert.equal(view.releases.length, 0);
});

test("object key order does not change the contract outcome", async () => {
  const { recorder } = await fixture({
    report: (material) =>
      completedReport(material, {
        output: { moved: true },
      }),
  });
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-order",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(result.recorded, true);
  assert.equal(result.recorded && result.outcome, "inconclusive");
});


test("a report from another execution is rejected", async () => {
  const { recorder } = await fixture({
    report: (material) =>
      completedReport(material, { executionId: "other-execution" }),
  });
  await assert.rejects(
    () =>
      recorder.recordTrial(
        {
          executionId: EXECUTION,
          sessionId: SESSION,
          binding: BINDING,
          ref: REF,
          mutationId: "m-other-execution",
          expectedRevision: 1,
        },
        context,
      ),
    (error: unknown) => {
      assert.ok(error instanceof ExecutionError);
      assert.equal(error.code, "binding_mismatch");
      return true;
    },
  );
});

test("invalid recorder inputs fail before reading any material", async () => {
  const { recorder } = await fixture();
  const base = {
    executionId: EXECUTION,
    sessionId: SESSION,
    binding: BINDING,
    ref: REF,
    mutationId: "m-invalid",
    expectedRevision: 1,
  };
  const cases: readonly {
    readonly caseId: string;
    readonly input: Record<string, unknown>;
  }[] = [
    { caseId: "blank execution", input: { ...base, executionId: "" } },
    { caseId: "blank session", input: { ...base, sessionId: "" } },
    { caseId: "null binding", input: { ...base, binding: null } },
    { caseId: "array binding", input: { ...base, binding: [] } },
    {
      caseId: "blank scope",
      input: {
        ...base,
        binding: { portId: "port-1", scopeId: "" },
      },
    },
    {
      caseId: "blank port",
      input: { ...base, binding: { portId: "", scopeId: "scope-1" } },
    },
    { caseId: "null ref", input: { ...base, ref: null } },
    { caseId: "array ref", input: { ...base, ref: [] } },
  ];
  await assert.rejects(
    () => recorder.recordTrial(null as never, context),
    (error: unknown) => {
      assert.ok(error instanceof ExecutionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
  for (const { caseId, input } of cases) {
    await assert.rejects(
      () => recorder.recordTrial(input as never, context),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError, caseId);
        assert.equal(error.code, "invalid_input", caseId);
        return true;
      },
      caseId,
    );
  }
});

test("a non-terminal execution is not recorded as usage", async () => {
  const { recorder } = await fixture({
    report: (material) => {
      const {
        endedAt: _endedAt,
        output: _output,
        error: _error,
        stopReason: _stopReason,
        ...running
      } = completedReport(material);
      return { ...running, status: "running", completeness: "partial" };
    },
  });
  const result = await recorder.recordUsage(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      releaseId: "release:missing",
      mutationId: "m-usage-running",
      expectedRevision: 1,
    },
    context,
  );
  assert.deepEqual(result, {
    recorded: false,
    reason: "execution_not_terminal",
  });
});

test("usage success requires and preserves the released identity", async () => {
  const { registry, recorder } = await fixture();
  await registry.recordValidation(
    {
      ref: REF,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-base-validation",
      expectedRevision: 1,
    },
    context,
  );
  await registry.publish(
    {
      target: { type: "base", ref: REF },
      mutationId: "m-base-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );
  const view = await registry.getExact(REF, context);
  const release = view.releases[0]!;
  const result = await recorder.recordUsage(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      releaseId: release.releaseId,
      mutationId: "m-usage-success",
      expectedRevision: 3,
    },
    context,
  );
  assert.equal(result.recorded, true);
  assert.ok(result.recorded && result.recordId?.startsWith("usage:"));
});


test("a failed report carries its error code into the trial fact", async () => {
  const { recorder } = await fixture({
    report: (material) =>
      completedReport(material, {
        status: "failed",
        error: { code: "adapter_failed", message: "tool broke" },
      }),
  });
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-error",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(result.recorded, true);
  assert.equal(result.recorded && result.outcome, "failed");
});


test("an unknown execution records inconclusive trial evidence", async () => {
  const { recorder } = await fixture({
    report: (material) =>
      completedReport(material, {
        status: "unknown",
        completeness: "unknown",
      }),
  });
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-unknown-status",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(result.recorded, true);
  assert.equal(result.recorded && result.outcome, "inconclusive");
});

test("a cancelled execution records inconclusive trial evidence", async () => {
  const { recorder } = await fixture({
    report: (material) =>
      completedReport(material, {
        status: "cancelled",
        endedAt: 2_000,
      }),
  });
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-cancelled",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(result.recorded, true);
  assert.equal(result.recorded && result.outcome, "inconclusive");
});

test("a derived material with an identity-bound literal output records observed", async () => {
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
      providerRegistrationRevision: "rev-1",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: {
        implementationId: IMPLEMENTATION.implementationId,
        implementationVersion: IMPLEMENTATION.implementationVersion,
        bindingKey: IMPLEMENTATION.bindingKey,
      },
      mutationId: "m-base",
      expectedRevision: 0,
    },
    context,
  );
  const irContent = JSON.stringify({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "call",
      callId: "move",
      target: REF,
      inputs: {},
    },
    outputs: { moved: { type: "literal", value: true } },
  });
  const derivedDefinition = {
    kind: "derived" as const,
    namespace: "fixture.game",
    skillId: "travel",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of" as const,
      scheme: "fixture-build",
      values: ["r1"],
    },
    description: "Travel and report the literal result.",
    inputContract: { id: "fixture.move.input", version: "1" },
    outputContract: { id: "fixture.move.output", version: "1" },
    execution: {
      type: "derived" as const,
      artifact: { id: "fixture.travel.ir", version: "1", content: irContent },
    },
    dependencyRefs: [REF],
    lineage: { relation: "derived-from" as const, sources: [REF] },
  };
  const candidate = await registry.createCandidate(
    {
      definition: derivedDefinition,
      changeSummary: "derived trial candidate",
      mutationId: "m-derived",
      expectedRevision: 0,
    },
    context,
  );
  const parsed = parseSkillIr(irContent);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  const body = {
    format: "ludens.fixed-execution" as const,
    schemaVersion: 1 as const,
    root: candidate.ref,
    closureFingerprint: `sha256:${"b".repeat(64)}`,
    order: [candidate.ref, REF],
    nodes: [
      {
        ref: candidate.ref,
        kind: "derived" as const,
        gameVersionRequirement: derivedDefinition.gameVersionRequirement,
        versionMatch: { status: "compatible" as const },
        derived: {
          artifactId: "fixture.travel.ir",
          artifactVersion: "1",
          irSchemaVersion: 1,
          ir: parsed.document,
          maxDepth: parsed.maxDepth,
          callSites: parsed.callSites,
        },
      },
      {
        ref: REF,
        kind: "base" as const,
        gameVersionRequirement: baseDefinition.gameVersionRequirement,
        versionMatch: { status: "compatible" as const },
        base: {
          registrationId: IMPLEMENTATION.registrationId,
          providerId: "provider-1",
          providerRegistrationRevision:
            IMPLEMENTATION.providerRegistrationRevision,
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            bindingKey: IMPLEMENTATION.bindingKey,
            implementationId: IMPLEMENTATION.implementationId,
            implementationVersion: IMPLEMENTATION.implementationVersion,
          },
          bindingAvailability: "available" as const,
        },
      },
    ],
    edges: [{ from: candidate.ref, to: REF }],
    inputs: {},
    environment: {
      actualGameVersion: { scheme: "fixture-build", value: "r1" },
      environmentRevision: "env-r1",
      allowedNamespaces: ["fixture.game"],
    },
    authorization: {
      grantRef: "grant-1",
      requiredNamespaces: ["fixture.game"],
      allowedNamespaces: ["fixture.game"],
    },
    budget: {
      request: {
        closureNodes: 2,
        maxDepth: 1,
        maxCalls: 1,
        maxLoopIterations: 0,
        runtimeEnforcementRequired: true,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
      },
    },
    validator: { validatorId: "validator.test", validatorVersion: "1" },
  };
  const description: FixedExecutionDescription = {
    ...body,
    fingerprint: computeFixedDescriptionFingerprint(body),
  };
  const store = createInMemoryExecutionMaterialStore();
  const material = createExecutionMaterial({
    materialRef: "material-derived",
    sessionId: SESSION,
    origin: {
      sessionId: SESSION,
      turnId: "turn-1",
      runId: "run-1",
      toolCallId: "call-1",
    },
    description,
    binding: BINDING,
    environment: {
      adapterId: "adapter.fixture",
      gameVersion: { scheme: "fixture-build", value: "r1" },
      environmentRevision: "env-r1",
    },
    clock: () => 1_000,
  });
  await store.create(material);
  await store.update(
    {
      ...material,
      executionId: EXECUTION,
      version: 1,
      report: completedReport(material, { executionId: EXECUTION }),
    },
    0,
  );
  const recorder = createSkillEvidenceRecorder({
    registry,
    materialStore: store,
    resolveOutputContract: async () => MOVE_SCHEMA,
  });
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: candidate.ref,
      mutationId: "m-derived-trial",
      expectedRevision: 1,
    },
    context,
  );
  assert.equal(result.recorded, true);
  assert.equal(result.recorded && result.outcome, "observed");
});


test("a queued material is not recorded as a trial", async () => {
  const { recorder } = await fixture({
    report: (material) => {
      const {
        endedAt: _endedAt,
        output: _output,
        error: _error,
        stopReason: _stopReason,
        ...queued
      } = completedReport(material);
      return { ...queued, status: "queued", completeness: "unknown" };
    },
  });
  const result = await recorder.recordTrial(
    {
      executionId: EXECUTION,
      sessionId: SESSION,
      binding: BINDING,
      ref: REF,
      mutationId: "m-trial-queued",
      expectedRevision: 1,
    },
    context,
  );
  assert.deepEqual(result, {
    recorded: false,
    reason: "execution_not_terminal",
  });
});

test("trial evidence uses only root JS verification and ignores child verifiers", async () => {
  const cases = [
    {
      label: "root verifier passed",
      hasVerify: true,
      validations: [
        {
          valid: true,
          summary: "root ok",
          evidence: [
            { kind: "skill_js_verify", ref: `js-verify:${EXECUTION}:root`, observedAt: 1500 },
          ],
        },
      ],
      expected: "observed",
    },
    {
      label: "root verifier failed",
      hasVerify: true,
      validations: [
        {
          valid: false,
          summary: "root fail",
          evidence: [
            { kind: "skill_js_verify", ref: `js-verify:${EXECUTION}:root`, observedAt: 1500 },
          ],
        },
      ],
      expected: "failed",
    },
    {
      label: "child verifier cannot certify root without verifier",
      hasVerify: false,
      validations: [
        {
          valid: true,
          summary: "child ok",
          evidence: [
            { kind: "skill_js_verify", ref: `js-verify:${EXECUTION}:root/code#1`, observedAt: 1500 },
          ],
        },
      ],
      expected: "inconclusive",
    },
  ] as const;

  for (const item of cases) {
    const registry = createSkillRegistry({ store: createMemoryRegistryStore() });
    await registry.open();
    await registry.registerBase(
      {
        definition: baseDefinition,
        providerRegistrationRevision: IMPLEMENTATION.providerRegistrationRevision,
        contract: { id: "fixture.move.exec", version: "1" },
        implementation: {
          implementationId: IMPLEMENTATION.implementationId,
          implementationVersion: IMPLEMENTATION.implementationVersion,
          bindingKey: IMPLEMENTATION.bindingKey,
        },
        mutationId: `m-base-${item.label}`,
        expectedRevision: 0,
      },
      context,
    );
    const jsDoc = {
      format: "ludens.skill-js" as const,
      schemaVersion: 1 as const,
      dependencies: { dep: REF },
      outputSchema: MOVE_SCHEMA,
      code: "await api.call('dep', {}); return { moved: true };",
      ...(item.hasVerify ? { verify: "return { ok: output.moved };" } : {}),
    };
    const candidate = await registry.createCandidate(
      {
        definition: {
          kind: "derived",
          namespace: "fixture.game",
          skillId: "js_verify_test",
          version: "1.0.0",
          gameVersionRequirement: baseDefinition.gameVersionRequirement,
          description: "JS verification provenance test.",
          inputContract: { id: "fixture.move.input", version: "1" },
          outputContract: { id: "fixture.move.output", version: "1" },
          execution: {
            type: "derived",
            artifact: {
              id: "fixture.js.verify",
              version: "1",
              content: JSON.stringify(jsDoc),
            },
          },
          dependencyRefs: [REF],
          lineage: { relation: "derived-from", sources: [REF] },
        },
        changeSummary: item.label,
        mutationId: `m-cand-${item.label}`,
        expectedRevision: 0,
      },
      context,
    );
    const body = {
      format: "ludens.fixed-execution" as const,
      schemaVersion: 1 as const,
      root: candidate.ref,
      closureFingerprint: `sha256:${"c".repeat(64)}`,
      order: [candidate.ref, REF],
      nodes: [
        {
          ref: candidate.ref,
          kind: "derived" as const,
          gameVersionRequirement: baseDefinition.gameVersionRequirement,
          versionMatch: { status: "compatible" as const },
          derived: {
            kind: "js" as const,
            artifactId: "fixture.js.verify",
            artifactVersion: "1",
            jsSchemaVersion: 1 as const,
            js: jsDoc,
            outputSchema: MOVE_SCHEMA,
            dependencyInputSchemas: { dep: { type: "object" as const, fields: {} } },
            maxDepth: 1,
            callSites: 1,
            maxCalls: 2,
            maxDurationMs: 10_000,
          },
        },
        {
          ref: REF,
          kind: "base" as const,
          gameVersionRequirement: baseDefinition.gameVersionRequirement,
          versionMatch: { status: "compatible" as const },
          base: {
            registrationId: IMPLEMENTATION.registrationId,
            providerId: "provider-1",
            providerRegistrationRevision: IMPLEMENTATION.providerRegistrationRevision,
            contract: { id: "fixture.move.exec", version: "1" },
            implementation: {
              bindingKey: IMPLEMENTATION.bindingKey,
              implementationId: IMPLEMENTATION.implementationId,
              implementationVersion: IMPLEMENTATION.implementationVersion,
            },
            bindingAvailability: "available" as const,
          },
        },
      ],
      edges: [{ from: candidate.ref, to: REF }],
      inputs: {},
      environment: {
        actualGameVersion: { scheme: "fixture-build", value: "r1" },
        environmentRevision: "env-r1",
        allowedNamespaces: ["fixture.game"],
      },
      authorization: {
        grantRef: "grant-1",
        requiredNamespaces: ["fixture.game"],
        allowedNamespaces: ["fixture.game"],
      },
      budget: {
        request: {
          closureNodes: 2,
          maxDepth: 1,
          maxCalls: 2,
          maxLoopIterations: 0,
          runtimeEnforcementRequired: true,
        },
        granted: {
          budgetRef: "budget-1",
          maxClosureNodes: 10,
          maxDepth: 4,
          maxCalls: 8,
          maxLoopIterations: 8,
        },
      },
      validator: { validatorId: "validator.test", validatorVersion: "1" },
    };
    const description: FixedExecutionDescription = {
      ...body,
      fingerprint: computeFixedDescriptionFingerprint(body),
    };
    const store = createInMemoryExecutionMaterialStore();
    const material = createExecutionMaterial({
      materialRef: `material-js-${item.label}`,
      sessionId: SESSION,
      origin: { sessionId: SESSION, turnId: "t1", runId: "r1", toolCallId: "c1" },
      description,
      binding: BINDING,
      environment: {
        adapterId: "adapter.fixture",
        gameVersion: { scheme: "fixture-build", value: "r1" },
        environmentRevision: "env-r1",
      },
      clock: () => 1_000,
    });
    await store.create(material);
    await store.update(
      {
        ...material,
        executionId: EXECUTION,
        version: 1,
        report: completedReport(material, {
          executionId: EXECUTION,
          domainValidations: item.validations,
        }),
      },
      0,
    );
    const recorder = createSkillEvidenceRecorder({
      registry,
      materialStore: store,
      resolveOutputContract: async () => MOVE_SCHEMA,
    });
    const trial = await recorder.recordTrial(
      {
        executionId: EXECUTION,
        sessionId: SESSION,
        ref: candidate.ref,
        mutationId: `verify-${item.label}`,
        expectedRevision: 1,
      },
      context,
    );
    assert.equal(trial.recorded && trial.outcome, item.expected, item.label);
  }
});

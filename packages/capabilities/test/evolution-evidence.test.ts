import assert from "node:assert/strict";
import { test } from "node:test";

import {
  mapTrialEvidence,
  recordCandidateValidation,
  type TrialExecutionFact,
  type TrialVerification,
} from "@ludensagent/capabilities/evolution";
import {
  createSkillRegistry,
  RegistryError,
  type RegistryContext,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type { SkillValidationOutcome } from "@ludensagent/capabilities/evolution";

import { baseDefinition, baseRef, refOf } from "./evolution-helpers.ts";

const context: RegistryContext = {
  actorId: "evidence-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.evidence.validation",
  ],
  providerId: "provider-1",
};

function fact(overrides: Partial<TrialExecutionFact> = {}): TrialExecutionFact {
  return {
    executionId: "execution-1",
    root: baseRef,
    status: "completed",
    completeness: "complete",
    output: { reached: true },
    evidenceRefs: ["result:fixture"],
    gameVersion: { scheme: "fixture-build", value: "r1" },
    environmentRevision: "env-1",
    callStatuses: ["completed"],
    ...overrides,
  };
}

const verification: TrialVerification = {
  outputSchema: {
    type: "object",
    fields: { reached: { type: "boolean" } },
    additional: false,
  },
  requiredOutputKeys: ["reached"],
  expectedLiterals: { reached: true },
};

test("a completed execution with matching output is observed with exact environment", () => {
  const evidence = mapTrialEvidence(fact(), verification);

  assert.equal(evidence.outcome, "observed");
  assert.deepEqual(evidence.environment, {
    gameVersion: { scheme: "fixture-build", value: "r1" },
    environmentRevision: "env-1",
  });
  assert.deepEqual(evidence.evidenceRefs, ["result:fixture"]);
  assert.deepEqual(evidence.blockers, []);
  assert.equal(evidence.completeness, "complete");
});

test("completion alone is not observed: the definition-bound verify contract decides", () => {
  const cases: readonly {
    readonly caseId: string;
    readonly fact: TrialExecutionFact;
    readonly expectation: TrialVerification | null;
    readonly outcome: string;
    readonly blocker: string;
  }[] = [
    {
      caseId: "output contract mismatch",
      fact: fact({ output: { reached: "yes" } }),
      expectation: verification,
      outcome: "failed",
      blocker: "output_contract_mismatch",
    },
    {
      caseId: "identity-bound value mismatch",
      fact: fact({ output: { reached: false } }),
      expectation: verification,
      outcome: "failed",
      blocker: "output_value_mismatch:reached",
    },
    {
      caseId: "unavailable verifier",
      fact: fact(),
      expectation: null,
      outcome: "inconclusive",
      blocker: "verify_contract_unavailable",
    },
    {
      caseId: "missing output",
      fact: fact({ output: undefined }),
      expectation: verification,
      outcome: "failed",
      blocker: "output_missing",
    },
    {
      caseId: "missing required key",
      fact: fact({ output: {} }),
      expectation: {
        outputSchema: { type: "object", fields: {}, additional: true },
        requiredOutputKeys: ["reached"],
        expectedLiterals: { reached: true },
      },
      outcome: "failed",
      blocker: "output_key_missing:reached",
    },
    {
      caseId: "partial completeness",
      fact: fact({ completeness: "partial" }),
      expectation: verification,
      outcome: "inconclusive",
      blocker: "report_incomplete",
    },
    {
      caseId: "unknown completeness",
      fact: fact({ completeness: "unknown" }),
      expectation: verification,
      outcome: "inconclusive",
      blocker: "report_incomplete",
    },
    {
      caseId: "cancelled execution",
      fact: fact({ status: "cancelled" }),
      expectation: verification,
      outcome: "inconclusive",
      blocker: "execution_cancelled",
    },
    {
      caseId: "unknown execution",
      fact: fact({ status: "unknown" }),
      expectation: verification,
      outcome: "inconclusive",
      blocker: "execution_unknown",
    },
    {
      caseId: "unknown call status",
      fact: fact({ callStatuses: ["completed", "unknown"] }),
      expectation: verification,
      outcome: "inconclusive",
      blocker: "call_status_unknown",
    },
    {
      caseId: "rejected call",
      fact: fact({ callStatuses: ["completed", "rejected"] }),
      expectation: verification,
      outcome: "failed",
      blocker: "call_rejected",
    },
    {
      caseId: "failed execution with complete evidence",
      fact: fact({ status: "failed", errorCode: "adapter_failed" }),
      expectation: verification,
      outcome: "failed",
      blocker: "execution_failed",
    },
    {
      caseId: "no evidence refs",
      fact: fact({ evidenceRefs: [] }),
      expectation: verification,
      outcome: "inconclusive",
      blocker: "evidence_missing",
    },
  ];

  for (const { caseId, fact: input, expectation: expected, outcome, blocker } of cases) {
    const evidence = mapTrialEvidence(input, expected);
    assert.equal(evidence.outcome, outcome, `${caseId}: outcome`);
    assert.ok(
      evidence.blockers.includes(blocker),
      `${caseId}: expected blocker ${blocker}, got ${evidence.blockers.join(",")}`,
    );
  }
});

test("non-terminal executions produce inconclusive evidence and are not a trial result", () => {
  for (const status of ["queued", "running"] as const) {
    const evidence = mapTrialEvidence(fact({ status }), verification);
    assert.equal(evidence.outcome, "inconclusive", status);
    assert.ok(evidence.blockers.includes("execution_not_terminal"), status);
    assert.equal(evidence.completeness, "partial", status);
  }
});

test("validation outcomes are recorded only for exact conclusive content", async () => {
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
    context,
  );

  const outcomes: readonly {
    readonly caseId: string;
    readonly outcome: SkillValidationOutcome;
    readonly recorded: boolean;
    readonly status: string;
  }[] = [
    {
      caseId: "valid",
      outcome: {
        status: "valid",
        root: baseRef,
        contentHash: baseRef.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [],
        dependencyRefs: [],
        analysis: {} as never,
      },
      recorded: true,
      status: "passed",
    },
    {
      caseId: "invalid",
      outcome: {
        status: "invalid",
        root: baseRef,
        contentHash: baseRef.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [
          {
            code: "invalid_ir",
            severity: "error",
            path: "ir.root",
            message: "unsupported node",
          },
        ],
      },
      recorded: true,
      status: "failed",
    },
    {
      caseId: "many diagnostics",
      outcome: {
        status: "invalid",
        root: baseRef,
        contentHash: baseRef.contentHash,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: Array.from({ length: 40 }, (_, index) => ({
          code: "invalid_ir",
          severity: "error" as const,
          path: `ir.${index}`,
          message: "unsupported",
        })),
      },
      recorded: true,
      status: "failed",
    },
    {
      caseId: "unavailable",
      outcome: {
        status: "unavailable",
        root: baseRef,
        contentHash: undefined,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [],
      },
      recorded: false,
      status: "unavailable",
    },
    {
      caseId: "unknown",
      outcome: {
        status: "unknown",
        root: baseRef,
        contentHash: undefined,
        validatorId: "validator-1",
        validatorVersion: "1",
        diagnostics: [],
      },
      recorded: false,
      status: "unknown",
    },
  ];

  for (const [index, entry] of outcomes.entries()) {
    const registryForCase = registry;
    const result = await recordCandidateValidation(
      registryForCase,
      { validate: async () => entry.outcome },
      {
        ref: baseRef,
        mutationId: `m-validation-${index}`,
        expectedRevision: index + 1,
      },
      context,
    );
    assert.equal(result.recorded, entry.recorded, `${entry.caseId}: recorded`);
    assert.equal(result.status, entry.status, `${entry.caseId}: status`);
    if (entry.caseId === "many diagnostics") {
      assert.equal(result.diagnostics.length, 32);
    }
  }

});

test("validation evidence for another content hash is rejected, not recorded", async () => {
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
    context,
  );

  await assert.rejects(
    () =>
      recordCandidateValidation(
        registry,
        {
          validate: async () => ({
            status: "valid",
            root: baseRef,
            contentHash: `sha256:${"f".repeat(64)}`,
            validatorId: "validator-1",
            validatorVersion: "1",
            diagnostics: [],
            dependencyRefs: [],
            analysis: {} as never,
          }),
        },
        {
          ref: baseRef,
          mutationId: "m-mismatch",
          expectedRevision: 1,
        },
        context,
      ),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "evidence_mismatch");
      return true;
    },
  );
});

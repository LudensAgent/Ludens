import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createDerivedCandidate,
  createMergeCandidate,
  readHistoricalDefinition,
  reviseDerivedCandidate,
} from "@ludensagent/capabilities/evolution";
import {
  createSkillRegistry,
  RegistryError,
  type RegistryContext,
  type SkillDefinitionInput,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

import {
  baseDefinition,
  baseRef,
  derivedDefinition,
  irDocument,
  refOf,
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
  ],
};

const baseImplementation = {
  providerRegistrationRevision: "1",
  contract: { id: "fixture.move.exec", version: "1" },
  implementation: {
    implementationId: "fixture.move",
    implementationVersion: "1",
    bindingKey: "fixture.binding",
  },
};

async function fixture() {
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
      ...baseImplementation,
      mutationId: "m-base",
      expectedRevision: 0,
    },
    providerContext,
  );
  const scanDefinition = {
    ...baseDefinition,
    skillId: "scan",
    description: "Scan the nearby area.",
    execution: {
      type: "base" as const,
      contract: { id: "fixture.scan.exec", version: "1" },
    },
    inputContract: { id: "fixture.scan.input", version: "1" },
    outputContract: { id: "fixture.scan.output", version: "1" },
  } satisfies SkillDefinitionInput;
  await registry.registerBase(
    {
      definition: scanDefinition,
      ...baseImplementation,
      mutationId: "m-scan",
      expectedRevision: 0,
    },
    providerContext,
  );
  return {
    registry,
    reader: { getExact: (ref: SkillRef) => registry.getExact(ref, agentContext) },
    scanRef: refOf(scanDefinition),
  };
}

function candidateRequest(
  definition: SkillDefinitionInput,
  overrides: Partial<Parameters<typeof createDerivedCandidate>[1]> = {},
) {
  return {
    definition,
    changeSummary: "derive a candidate from exact sources",
    mutationId: "m-candidate",
    expectedRevision: 0,
    ...overrides,
  };
}

test("a derived candidate keeps exact lineage and does not inherit evidence", async () => {
  const { registry, reader } = await fixture();
  const definition = derivedDefinition();
  const created = await createDerivedCandidate(
    registry,
    candidateRequest(definition),
    agentContext,
  );

  assert.equal(created.outcome.ref.contentHash, refOf(definition).contentHash);
  assert.equal(created.conflictReportId, null);
  const view = await registry.getCandidate(
    "fixture.game",
    "travel",
    1,
    agentContext,
  );
  assert.equal(view.status, "open");
  assert.equal(view.lineage?.relation, "derived-from");
  assert.deepEqual(view.lineage?.sources, [baseRef]);
  assert.deepEqual(view.validationRecordIds, []);
  assert.deepEqual(view.trialRecordIds, []);

  const source = await reader.getExact(baseRef);
  assert.equal(source.definition.contentHash, baseRef.contentHash);
});

test("derivation rejects base definitions and invalid lineage cardinality", async () => {
  const { registry, scanRef } = await fixture();
  const cases: readonly {
    readonly caseId: string;
    readonly definition: SkillDefinitionInput;
  }[] = [
    { caseId: "base definition", definition: baseDefinition },
    {
      caseId: "combined-from with one source",
      definition: derivedDefinition({
        lineage: { relation: "combined-from", sources: [baseRef] },
      }),
    },
    {
      caseId: "derived-from with two sources",
      definition: derivedDefinition({
        lineage: { relation: "derived-from", sources: [baseRef, scanRef] },
      }),
    },
  ];

  for (const [index, { caseId, definition }] of cases.entries()) {
    await assert.rejects(
      () =>
        createDerivedCandidate(
          registry,
          candidateRequest(definition, {
            mutationId: `m-invalid-${index}`,
          }),
          agentContext,
        ),
      (error: unknown) => {
        assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
        assert.equal(error.code, "invalid_input", `${caseId}: code`);
        return true;
      },
      caseId,
    );
  }
});

test("dependencyRefs must equal actual IR call targets, so lineage never becomes a dependency", async () => {
  const { registry, scanRef } = await fixture();
  const cases: readonly {
    readonly caseId: string;
    readonly definition: SkillDefinitionInput;
  }[] = [
    {
      caseId: "declared dependency that the IR does not call",
      definition: {
        ...derivedDefinition(),
        dependencyRefs: [baseRef, scanRef],
      } as SkillDefinitionInput,
    },
    {
      caseId: "IR call target that is not declared",
      definition: {
        ...derivedDefinition(),
        dependencyRefs: [],
      } as SkillDefinitionInput,
    },
    {
      caseId: "invalid IR content",
      definition: derivedDefinition({ content: "{invalid" }),
    },
  ];

  for (const [index, { caseId, definition }] of cases.entries()) {
    await assert.rejects(
      () =>
        createDerivedCandidate(
          registry,
          candidateRequest(definition, {
            mutationId: `m-deps-${index}`,
          }),
          agentContext,
        ),
      (error: unknown) => {
        assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
        assert.equal(error.code, "invalid_input", `${caseId}: code`);
        return true;
      },
      caseId,
    );
  }
});

test("merge creates a new candidate with combined-from lineage while sources remain readable", async () => {
  const { registry, reader, scanRef } = await fixture();
  const merged = derivedDefinition({
    skillId: "integrated-travel",
    description: "Travel with continuous local scanning.",
    dependencyRefs: [baseRef],
    content: irDocument(),
    lineage: { relation: "combined-from", sources: [baseRef, scanRef] },
  });

  const created = await createMergeCandidate(
    registry,
    candidateRequest(merged, {
      mutationId: "m-merge",
      conflictReportId: `sha256:${"a".repeat(64)}`,
    }),
    agentContext,
  );

  assert.equal(created.conflictReportId, `sha256:${"a".repeat(64)}`);
  const mergedView = await registry.getExact(created.outcome.ref, agentContext);
  const mergeLifecycle = mergedView.lifecycle.find(
    (record) => record.operation === "create_candidate",
  );
  assert.deepEqual(mergeLifecycle?.evidenceRefs, [
    `sha256:${"a".repeat(64)}`,
  ]);
  const view = await registry.getCandidate(
    "fixture.game",
    "integrated-travel",
    1,
    agentContext,
  );
  assert.equal(view.lineage?.relation, "combined-from");
  assert.deepEqual(view.lineage?.sources, [baseRef, scanRef]);
  assert.deepEqual(view.definition.dependencyRefs, [baseRef]);

  const travelSource = await reader.getExact(baseRef);
  const scanSource = await reader.getExact(scanRef);
  assert.equal(travelSource.definition.version, "1.0.0");
  assert.equal(scanSource.definition.contentHash, scanRef.contentHash);

  const withoutReport = await createMergeCandidate(
    registry,
    candidateRequest(
      derivedDefinition({
        skillId: "integrated-travel-no-report",
        description: "Travel with continuous local scanning, no report citation.",
        dependencyRefs: [baseRef],
        content: irDocument(),
        lineage: { relation: "combined-from", sources: [baseRef, scanRef] },
      }),
      { mutationId: "m-merge-no-report", expectedRevision: 0 },
    ),
    agentContext,
  );
  assert.equal(withoutReport.conflictReportId, null);

  await assert.rejects(
    () =>
      createMergeCandidate(
        registry,
        candidateRequest(
          derivedDefinition({ skillId: "merge-two" }),
          { mutationId: "m-merge-two" },
        ),
        agentContext,
      ),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

test("revision creates a new immutable hash and does not inherit old evidence", async () => {
  const { registry, reader } = await fixture();
  const first = await createDerivedCandidate(
    registry,
    candidateRequest(derivedDefinition()),
    agentContext,
  );
  await registry.recordValidation(
    {
      ref: first.outcome.ref,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-validation",
      expectedRevision: 1,
    },
    agentContext,
  );
  await registry.recordTrial(
    {
      ref: first.outcome.ref,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
      },
      evidenceRefs: ["report:first"],
      mutationId: "m-trial",
      expectedRevision: 2,
    },
    agentContext,
  );

  const revised = await reviseDerivedCandidate(
    registry,
    {
      ...candidateRequest(
        derivedDefinition({
          version: "1.0.1",
          description: "Travel safely, with a revised route check.",
        }),
      ),
      namespace: "fixture.game",
      skillId: "travel",
      candidateRevision: 1,
      mutationId: "m-revise",
      expectedRevision: 3,
    },
    agentContext,
  );

  assert.notEqual(revised.outcome.ref.contentHash, first.outcome.ref.contentHash);
  const second = await registry.getCandidate(
    "fixture.game",
    "travel",
    2,
    agentContext,
  );
  assert.equal(second.status, "open");
  assert.deepEqual(second.validationRecordIds, []);
  assert.deepEqual(second.trialRecordIds, []);
  const old = await reader.getExact(first.outcome.ref);
  assert.equal(old.definition.contentHash, first.outcome.ref.contentHash);
});

test("mutation replays are idempotent and conflicting payloads are rejected", async () => {
  const { registry } = await fixture();
  const first = await createDerivedCandidate(
    registry,
    candidateRequest(derivedDefinition()),
    agentContext,
  );
  const replay = await createDerivedCandidate(
    registry,
    candidateRequest(derivedDefinition()),
    agentContext,
  );
  assert.deepEqual(replay.outcome.recordIds, first.outcome.recordIds);
  assert.deepEqual(replay.outcome.ref, first.outcome.ref);

  await assert.rejects(
    () =>
      createDerivedCandidate(
        registry,
        candidateRequest(
          derivedDefinition({
            description: "A different payload under the same mutation id.",
          }),
        ),
        agentContext,
      ),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "mutation_conflict");
      return true;
    },
  );
});

test("conflict report citations must be exact content-addressed ids", async () => {
  const { registry } = await fixture();
  await assert.rejects(
    () =>
      createDerivedCandidate(
        registry,
        candidateRequest(derivedDefinition(), {
          conflictReportId: "report-1",
        }),
        agentContext,
      ),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

test("historical definitions are read exactly and never rewritten", async () => {
  const { reader } = await fixture();
  const historical = await readHistoricalDefinition(reader, baseRef);
  assert.deepEqual(historical.source, baseRef);
  assert.equal(historical.definition.contentHash, baseRef.contentHash);
  assert.equal(historical.definition.kind, "base");

  await assert.rejects(
    () =>
      readHistoricalDefinition(reader, {
        ...baseRef,
        contentHash: `sha256:${"f".repeat(64)}`,
      }),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "not_found");
      return true;
    },
  );
});

test("conflict report ids persist as candidate lifecycle evidence", async () => {
  const { registry } = await fixture();
  const reportId = `sha256:${"c".repeat(64)}`;
  const created = await createDerivedCandidate(
    registry,
    candidateRequest(derivedDefinition(), {
      mutationId: "m-evidence-create",
      conflictReportId: reportId,
    }),
    agentContext,
  );
  const createdView = await registry.getExact(created.outcome.ref, agentContext);
  const createdLifecycle = createdView.lifecycle.find(
    (record) => record.operation === "create_candidate",
  );
  assert.deepEqual(createdLifecycle?.evidenceRefs, [reportId]);
  assert.equal(createdLifecycle?.mutationId, "m-evidence-create");

  const revisedReport = `sha256:${"d".repeat(64)}`;
  const revised = await reviseDerivedCandidate(
    registry,
    {
      ...candidateRequest(
        derivedDefinition({ version: "1.0.2", description: "Revised." }),
        {
          mutationId: "m-evidence-revise",
          conflictReportId: revisedReport,
          expectedRevision: 1,
        },
      ),
      namespace: "fixture.game",
      skillId: "travel",
      candidateRevision: 1,
    },
    agentContext,
  );
  const revisedView = await registry.getExact(revised.outcome.ref, agentContext);
  const revisedLifecycle = revisedView.lifecycle.find(
    (record) =>
      record.operation === "revise_candidate" &&
      record.toStatus === "open",
  );
  assert.deepEqual(revisedLifecycle?.evidenceRefs, [revisedReport]);

  await assert.rejects(
    () =>
      createDerivedCandidate(
        registry,
        candidateRequest(derivedDefinition({ skillId: "evidence-replay" }), {
          mutationId: "m-evidence-replay",
          conflictReportId: reportId,
        }),
        agentContext,
      )
      .then(() =>
        createDerivedCandidate(
          registry,
          candidateRequest(derivedDefinition({ skillId: "evidence-replay" }), {
            mutationId: "m-evidence-replay",
            conflictReportId: revisedReport,
          }),
          agentContext,
        ),
      ),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "mutation_conflict");
      return true;
    },
  );
});

test("derivation surfaces exact schema-1 IR parser diagnostics on malformed IR", async () => {
  const { registry } = await fixture();
  const invalidIr = JSON.stringify({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [{ type: "bogus_node" }],
    },
    outputs: { skill: { type: "literal", value: "bad" } },
  });
  await assert.rejects(
    () =>
      createDerivedCandidate(
        registry,
        candidateRequest(
          derivedDefinition({
            skillId: "invalid-ir-detail",
            content: invalidIr,
          }),
        ),
        agentContext,
      ),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "invalid_input");
      assert.match(error.message, /must be a valid schema-1 Skill IR document/);
      assert.match(error.message, /ir\.root\.steps\[0\]\.type/);
      assert.match(error.message, /bogus_node/);
      return true;
    },
  );
});

for (const [label, patch, expected] of [
  [
    "an unsupported runtime limit",
    { limits: { maxWallTimeMs: 1_000 } },
    [
      "js.limits.maxWallTimeMs",
      "maxCalls",
      "maxDurationMs",
      "maxSleepMsPerCall",
      "maxTotalSleepMs",
    ],
  ],
  [
    "a syntax error in code",
    { code: "const value = 1;\nreturn );" },
    ["js.code:line:2: Unexpected token ')'"],
  ],
  [
    "an unsupported API method in verify",
    { verify: "\nreturn api.missing();" },
    ["js.verify:line:2: unsupported api method: missing"],
  ],
] as const) {
  test(`derivation reports the JS diagnostic for ${label}`, async () => {
    const { registry } = await fixture();
    const content = JSON.stringify({
      format: "ludens.skill-js",
      schemaVersion: 1,
      code: "return await api.call('move', {});",
      dependencies: { move: baseRef },
      ...patch,
    });
    await assert.rejects(
      createDerivedCandidate(
        registry,
        candidateRequest(derivedDefinition({ content })),
        agentContext,
      ),
      (error: unknown) => {
        assert.ok(error instanceof RegistryError);
        assert.equal(error.code, "invalid_input");
        assert.match(
          error.message,
          /definition\.execution\.artifact\.content must be a valid schema-1 ludens\.skill-js document/,
        );
        assert.doesNotMatch(error.message, /ir\.code/);
        for (const detail of expected) {
          assert.ok(error.message.includes(detail), `missing "${detail}" in "${error.message}"`);
        }
        return true;
      },
    );
  });
}

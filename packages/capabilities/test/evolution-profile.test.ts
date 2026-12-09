import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  buildSkillBehaviorProfile,
  readSkillBehaviorProfiles,
  type DeclaredSkillBehavior,
} from "@ludensagent/capabilities/evolution";
import {
  createSkillRegistry,
  RegistryError,
  type RegistryContext,
  type SkillDefinitionInput,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

const baseDefinition = {
  kind: "base",
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "exact",
    scheme: "fixture-build",
    value: "r1",
  },
  description: "Move to a block.",
  inputContract: { id: "fixture.move.input", version: "1" },
  outputContract: { id: "fixture.move.output", version: "1" },
  execution: {
    type: "base",
    contract: { id: "fixture.move.exec", version: "1" },
  },
  dependencyRefs: [],
  lineage: null,
} satisfies SkillDefinitionInput;

const hashedBase = withContentHash(baseDefinition);
const baseRef: SkillRef = {
  namespace: hashedBase.namespace,
  skillId: hashedBase.skillId,
  version: hashedBase.version,
  contentHash: hashedBase.contentHash,
};

const readerContext: RegistryContext = {
  actorId: "reader-1",
  source: "fixture",
  permissions: ["registry.read"],
};

function irWithCall(target: SkillRef): string {
  return JSON.stringify({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "call",
      callId: "move-once",
      target,
      inputs: {},
    },
    outputs: {
      reached: { type: "literal", value: true },
      label: { type: "literal", value: "moved" },
    },
  });
}

function derivedDefinition(
  content: string,
  overrides: Partial<SkillDefinitionInput> = {},
): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId: "travel",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: "Travel safely through a corridor.",
    inputContract: { id: "fixture.travel.input", version: "1" },
    outputContract: { id: "fixture.travel.output", version: "1" },
    execution: {
      type: "derived",
      artifact: { id: "fixture.travel.ir", version: "1", content },
    },
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
    ...overrides,
  } as SkillDefinitionInput;
}

function hashedDerivedRef(definition: SkillDefinitionInput): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

function exactViewOf(definition: SkillDefinitionInput) {
  const hashed = withContentHash(definition);
  return {
    definition: hashed,
    baseRegistration:
      definition.kind === "base"
        ? {
            registrationId: "registration-1",
            ref: hashedBase as SkillRef,
            providerId: "provider-1",
            providerRegistrationRevision: "1",
            contract: { id: "fixture.move.exec", version: "1" },
            implementation: {
              implementationId: "fixture.move",
              implementationVersion: "1",
              bindingKey: "fixture.binding",
            },
            status: "registered" as const,
            registeredBy: "provider-1",
            source: "fixture",
            registeredAt: "2026-11-17T00:00:00.000Z",
            aggregateRevision: 1,
          }
        : null,
    releases: [],
    lifecycle: [],
    defaultReleaseId: null,
    aggregateRevision: 1,
  };
}

test("derived behavior profile reports exact contract, IR summary and verify outputs", () => {
  const definition = derivedDefinition(irWithCall(baseRef));
  const hashed = withContentHash(definition);
  const ref = hashedDerivedRef(definition);

  const profile = buildSkillBehaviorProfile({
    view: {
      ...exactViewOf(definition),
      definition: hashed,
    },
    ref,
  });

  assert.deepEqual(profile.ref, ref);
  assert.equal(profile.contentHash, ref.contentHash);
  assert.equal(profile.kind, "derived");
  assert.equal(profile.description, "Travel safely through a corridor.");
  assert.deepEqual(profile.inputContract, {
    id: "fixture.travel.input",
    version: "1",
  });
  assert.deepEqual(profile.outputContract, {
    id: "fixture.travel.output",
    version: "1",
  });
  assert.deepEqual(profile.dependencyRefs, [baseRef]);
  assert.deepEqual(profile.lineage, {
    relation: "derived-from",
    sources: [baseRef],
  });
  assert.equal(profile.ir?.format, "ludens.skill-ir");
  assert.equal(profile.ir?.nodeCount, 1);
  assert.equal(profile.ir?.callSites, 1);
  assert.deepEqual(profile.ir?.callTargets, [baseRef]);
  assert.equal(profile.verify.kind, "ir-outputs");
  assert.equal(profile.verify.hasInterpretableIr, true);
  assert.deepEqual(profile.verify.outputKeys, ["label", "reached"]);
  assert.deepEqual(profile.verify.outputContract, {
    id: "fixture.travel.output",
    version: "1",
  });
  assert.equal(profile.completeness, "complete");
});

test("base behavior profile has no IR and uses the base contract for verify", () => {
  const profile = buildSkillBehaviorProfile({
    view: exactViewOf(baseDefinition),
    ref: baseRef,
  });

  assert.equal(profile.kind, "base");
  assert.equal(profile.ir, null);
  assert.equal(profile.verify.kind, "base-contract");
  assert.equal(profile.verify.hasInterpretableIr, false);
  assert.deepEqual(profile.verify.outputKeys, []);
  assert.equal(profile.completeness, "complete");
  assert.equal(profile.applicability.source, "unknown");
  assert.deepEqual(profile.applicability.values, []);
});

test("declared behavior hints are labeled as declared and never become verified facts", () => {
  const definition = derivedDefinition(irWithCall(baseRef));
  const ref = hashedDerivedRef(definition);
  const declared: DeclaredSkillBehavior = {
    applicability: ["route is blocked", "destination is known"],
    exclusions: ["destination unknown"],
    triggers: ["travel_to returns a geometry blocker"],
    preconditions: ["current grant allows digging"],
    constraints: [
      { key: "material.support", value: "preserve", hardness: "hard" },
      { key: "route.length", value: "shortest", hardness: "preference" },
    ],
    verifyNotes: ["position must enter the target range"],
    failureSemantics: ["report the blocking geometry"],
    recoveryBoundary: ["may change the local route only"],
  };

  const profile = buildSkillBehaviorProfile({
    view: exactViewOf(definition),
    ref,
    declared,
  });

  assert.equal(profile.applicability.source, "declared");
  assert.deepEqual(profile.applicability.values, declared.applicability);
  assert.deepEqual(profile.exclusions.values, declared.exclusions);
  assert.deepEqual(profile.triggers.values, declared.triggers);
  assert.deepEqual(profile.preconditions.values, declared.preconditions);
  assert.deepEqual(profile.constraints.values, declared.constraints);
  assert.deepEqual(profile.verify.notes, declared.verifyNotes);
  assert.deepEqual(profile.failureSemantics.values, declared.failureSemantics);
  assert.deepEqual(profile.recoveryBoundary.values, declared.recoveryBoundary);
});

test("candidate evidence ids default to empty when omitted", () => {
  const definition = derivedDefinition(irWithCall(baseRef));
  const ref = hashedDerivedRef(definition);
  const profile = buildSkillBehaviorProfile({
    view: exactViewOf(definition),
    ref,
    candidateEvidence: { candidateRevision: 2 },
  });
  assert.equal(profile.evidence.candidateRevision, 2);
  assert.deepEqual(profile.evidence.validationRecordIds, []);
  assert.deepEqual(profile.evidence.trialRecordIds, []);
});

test("profile rejects a ref that does not match the definition content hash", () => {
  const definition = derivedDefinition(irWithCall(baseRef));
  const ref = hashedDerivedRef(definition);
  const mismatched: SkillRef = {
    ...ref,
    contentHash: `sha256:${"f".repeat(64)}`,
  };

  assert.throws(
    () =>
      buildSkillBehaviorProfile({
        view: exactViewOf(definition),
        ref: mismatched,
      }),
    (error: unknown) => {
      assert.ok(error instanceof RegistryError);
      assert.equal(error.code, "evidence_mismatch");
      return true;
    },
  );
});

test("declared behavior input is validated at the owning boundary", () => {
  const definition = derivedDefinition(irWithCall(baseRef));
  const ref = hashedDerivedRef(definition);
  const cases: readonly {
    readonly caseId: string;
    readonly declared: unknown;
  }[] = [
    {
      caseId: "unknown field",
      declared: { autoExecute: true },
    },
    {
      caseId: "too many entries",
      declared: { applicability: Array.from({ length: 33 }, (_, i) => `a${i}`) },
    },
    { caseId: "blank entry", declared: { triggers: ["  "] } },
    { caseId: "oversized text", declared: { applicability: ["x".repeat(513)] } },
    {
      caseId: "invalid constraint hardness",
      declared: {
        constraints: [{ key: "k", value: "v", hardness: "mandatory" }],
      },
    },
    {
      caseId: "constraint without key",
      declared: { constraints: [{ value: "v", hardness: "hard" }] },
    },
    { caseId: "non-array", declared: { applicability: "blocked" } },
  ];

  for (const { caseId, declared } of cases) {
    assert.throws(
      () =>
        buildSkillBehaviorProfile({
          view: exactViewOf(definition),
          ref,
          declared: declared as DeclaredSkillBehavior,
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

test("reading profiles is bounded, ordered and exact-ref only", async () => {
  const base = withContentHash(baseDefinition);
  const derived = withContentHash(derivedDefinition(irWithCall(baseRef)));
  const definitions: Record<string, ReturnType<typeof withContentHash>> = {
    [`${base.namespace}/${base.skillId}@${base.version}`]: base,
    [`${derived.namespace}/${derived.skillId}@${derived.version}`]: derived,
  };
  const reader = {
    async getExact(ref: SkillRef) {
      const found = definitions[`${ref.namespace}/${ref.skillId}@${ref.version}`];
      assert.equal(found?.contentHash, ref.contentHash);
      return {
        definition: found,
        baseRegistration: found?.kind === "base" ? {
          registrationId: "registration-1",
          ref: baseRef,
          providerId: "provider-1",
          providerRegistrationRevision: "1",
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            implementationId: "fixture.move",
            implementationVersion: "1",
            bindingKey: "fixture.binding",
          },
          status: "registered" as const,
          registeredBy: "provider-1",
          source: "fixture",
          registeredAt: "2026-11-17T00:00:00.000Z",
          aggregateRevision: 1,
        } : null,
        releases: [],
        lifecycle: [],
        defaultReleaseId: null,
        aggregateRevision: 1,
      };
    },
  };

  const refs = [baseRef, hashedDerivedRef(derivedDefinition(irWithCall(baseRef)))];
  const profiles = await readSkillBehaviorProfiles(reader, { refs });

  assert.deepEqual(profiles.map((profile) => profile.ref), refs);

  const cases: readonly {
    readonly caseId: string;
    readonly input: Parameters<typeof readSkillBehaviorProfiles>[1];
  }[] = [
    { caseId: "empty subjects", input: { refs: [] } },
    {
      caseId: "duplicate subjects",
      input: { refs: [baseRef, baseRef] },
    },
    {
      caseId: "subject limit",
      input: {
        refs: [baseRef, refs[1]!],
        limits: { maxSubjects: 1 },
      },
    },
  ];

  for (const { caseId, input } of cases) {
    await assert.rejects(
      () => readSkillBehaviorProfiles(reader, input),
      (error: unknown) => {
        assert.ok(error instanceof RegistryError, `${caseId}: RegistryError`);
        assert.equal(error.code, "invalid_input", `${caseId}: code`);
        return true;
      },
      caseId,
    );
  }
});

test("a derived profile with unparseable IR is partial, not a fabricated success", () => {
  const definition = derivedDefinition("{not json");
  const ref = hashedDerivedRef(definition);

  const profile = buildSkillBehaviorProfile({
    view: exactViewOf(definition),
    ref,
  });

  assert.equal(profile.ir, null);
  assert.equal(profile.completeness, "partial");
  assert.equal(profile.verify.kind, "unavailable");
  assert.equal(profile.verify.hasInterpretableIr, false);
  assert.deepEqual(profile.verify.outputKeys, []);
});

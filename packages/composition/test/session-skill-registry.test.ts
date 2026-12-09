import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  RegistryError,
  createSkillRegistry,
  type RegistryContext,
  type SkillDefinitionInput,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import { createSessionSkillRegistry } from "@ludensagent/composition/session-skill-registry";
import {
  createDeploymentLockedClosureValidator,
  DERIVED_SKILL_CONTRACT_REF,
} from "@ludensagent/composition/skills";

const CONTRACTS: readonly ContractDefinition[] = [
  {
    ref: { id: "test.io", version: "1" },
    input: { type: "object", fields: { value: { type: "string" } }, optional: ["value"] },
    output: { type: "object", fields: { value: { type: "string" } }, optional: ["value"] },
  },
];

const PROVIDER_CTX: RegistryContext = {
  actorId: "package-lifecycle",
  source: "test",
  providerId: "test-adapter",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.evidence.validation",
    "registry.publish",
    "registry.lifecycle",
  ],
  readableNamespaces: ["test"],
};

const SESSION_CTX: RegistryContext = {
  actorId: "composition-agent",
  source: "composition",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.evidence.usage",
    "registry.publish",
    "registry.lifecycle",
  ],
  readableNamespaces: ["test"],
};

function baseDef(skillId = "base.step"): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: "test",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: { type: "exact", scheme: "test.semver", value: "1.0.0" },
    description: "Base step.",
    inputContract: { id: "test.io", version: "1" },
    outputContract: { id: "test.io", version: "1" },
    execution: { type: "base", contract: { id: "test.io", version: "1" } },
    dependencyRefs: [],
    lineage: null,
  };
}

function derivedDef(
  skillId: string,
  dependencyRefs: readonly SkillRef[],
  version = "1.0.0"
): SkillDefinitionInput {
  const firstDep = dependencyRefs[0]!;
  return {
    kind: "derived",
    namespace: "test",
    skillId,
    version,
    gameVersionRequirement: { type: "exact", scheme: "test.semver", value: "1.0.0" },
    description: `Derived skill ${skillId}.`,
    inputContract: DERIVED_SKILL_CONTRACT_REF,
    outputContract: DERIVED_SKILL_CONTRACT_REF,
    execution: {
      type: "derived",
      artifact: {
        id: skillId,
        version,
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          root: {
            type: "call",
            callId: "step_1",
            target: firstDep,
            inputs: {},
          },
          outputs: { skill: { type: "literal", value: skillId } },
        }),
      },
    },
    dependencyRefs,
    lineage: {
      relation: "derived-from",
      sources: dependencyRefs,
    },
  };
}

async function setupBaseRegistry(): Promise<{
  baseRegistry: SkillRegistry;
  baseRef: SkillRef;
}> {
  const baseRegistry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    lockedClosureValidator: { validate: () => ({ status: "valid" }) },
  });
  await baseRegistry.open();
  const registered = await baseRegistry.registerBase(
    {
      definition: baseDef("base.step"),
      providerRegistrationRevision: "1",
      contract: { id: "test.io", version: "1" },
      implementation: {
        implementationId: "impl-base-step",
        implementationVersion: "1.0.0",
        bindingKey: "binding:base.step",
      },
      mutationId: "mut-reg-base",
      expectedRevision: 0,
    },
    PROVIDER_CTX
  );
  await baseRegistry.recordValidation(
    {
      ref: registered.ref,
      validatorId: "test-validator",
      validatorVersion: "1.0.0",
      status: "passed",
      mutationId: "mut-val-base",
      expectedRevision: 1,
    },
    PROVIDER_CTX
  );
  await baseRegistry.publish(
    {
      target: { type: "base", ref: registered.ref },
      mutationId: "mut-pub-base",
      expectedRevision: 2,
    },
    PROVIDER_CTX
  );
  return { baseRegistry, baseRef: registered.ref };
}

async function publishDerived(
  registry: SkillRegistry,
  skillId: string,
  dependencyRefs: readonly SkillRef[]
): Promise<SkillRef> {
  const created = await registry.createCandidate(
    {
      definition: derivedDef(skillId, dependencyRefs),
      changeSummary: `create ${skillId}`,
      mutationId: `mut-create-${skillId}`,
      expectedRevision: 0,
    },
    SESSION_CTX
  );
  await registry.recordValidation(
    {
      ref: created.ref,
      validatorId: "test-validator",
      validatorVersion: "1.0.0",
      status: "passed",
      mutationId: `mut-val-${skillId}`,
      expectedRevision: 1,
    },
    SESSION_CTX
  );
  await registry.recordTrial(
    {
      ref: created.ref,
      outcome: "observed",
      environment: { gameVersion: { scheme: "test.semver", value: "1.0.0" } },
      mutationId: `mut-trial-${skillId}`,
      expectedRevision: 2,
    },
    SESSION_CTX
  );
  await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: "test",
        skillId,
        candidateRevision: 1,
      },
      mutationId: `mut-pub-${skillId}`,
      expectedRevision: 3,
    },
    SESSION_CTX
  );
  return created.ref;
}

describe("createSessionSkillRegistry", () => {
  it("isolates derived skills between sessions while sharing read-only base skills", async () => {
    const { baseRegistry, baseRef } = await setupBaseRegistry();
    const makeSession = () =>
      createSessionSkillRegistry({
        baseRegistry,
        store: createMemoryRegistryStore(),
        lockedClosureValidator: (layered) =>
          createDeploymentLockedClosureValidator({
            registry: () => layered,
            contracts: CONTRACTS,
            namespaces: ["test"],
          }),
      });
    const sessionA = makeSession();
    const sessionB = makeSession();
    await sessionA.open();
    await sessionB.open();

    try {
      const derivedA = await publishDerived(sessionA, "derived.alpha", [baseRef]);
      // Session A can chain a second derived skill on top of its own derived skill.
      const derivedA2 = await publishDerived(sessionA, "derived.alpha_chain", [derivedA]);

      const listA = await sessionA.listAuthorized({ namespaces: ["test"], includeCandidates: true }, SESSION_CTX);
      const listB = await sessionB.listAuthorized({ namespaces: ["test"], includeCandidates: true }, SESSION_CTX);

      assert.deepEqual(
        listA.map((s) => `${s.kind}:${s.skillId}`).sort(),
        ["base:base.step", "derived:derived.alpha", "derived:derived.alpha_chain"]
      );
      assert.deepEqual(
        listB.map((s) => `${s.kind}:${s.skillId}`).sort(),
        ["base:base.step"]
      );

      // Exact lookup & candidate lookup in Session B cannot see Session A's derived skills.
      await assert.rejects(
        () => sessionB.getExact(derivedA, SESSION_CTX),
        (err: unknown) => err instanceof RegistryError && err.code === "not_found"
      );
      await assert.rejects(
        () => sessionB.getExact(derivedA2, SESSION_CTX),
        (err: unknown) => err instanceof RegistryError && err.code === "not_found"
      );
      await assert.rejects(
        () => sessionB.getCandidate("test", "derived.alpha", 1, SESSION_CTX),
        (err: unknown) => err instanceof RegistryError && err.code === "not_found"
      );

      // Session B cannot create or publish a skill that depends on Session A's derived skill.
      await assert.rejects(
        () => publishDerived(sessionB, "derived.cross_session", [derivedA]),
        (err: unknown) => err instanceof RegistryError && err.code === "not_found"
      );

      // Derived candidate revisions, evidence records, usage, and lifecycle transitions stay session-local.
      const revised = await sessionA.reviseCandidate(
        {
          namespace: "test",
          skillId: "derived.alpha",
          candidateRevision: 1,
          definition: derivedDef("derived.alpha", [baseRef], "1.0.1"),
          changeSummary: "revise alpha",
          mutationId: "mut-revise-alpha",
          expectedRevision: 4,
        },
        SESSION_CTX
      );
      const alphaView = await sessionA.getExact(derivedA, SESSION_CTX);
      const alphaReleaseId = alphaView.releases[0]!.releaseId;
      const usageOutcome = await sessionA.recordUsage(
        {
          ref: derivedA,
          releaseId: alphaReleaseId,
          executionId: "exec-1",
          summary: "ran alpha",
          mutationId: "mut-usage-alpha",
          expectedRevision: 5,
        },
        SESSION_CTX
      );
      assert.ok((await sessionA.getEvidenceRecord(usageOutcome.recordIds[0]!, SESSION_CTX)) !== null);
      assert.equal(await sessionB.getEvidenceRecord(usageOutcome.recordIds[0]!, SESSION_CTX), null);
      assert.ok((await sessionA.getMutation("mut-usage-alpha", SESSION_CTX)) !== null);
      assert.equal(await sessionB.getMutation("mut-usage-alpha", SESSION_CTX), null);

      await sessionA.deprecate(
        { ref: derivedA, reason: "superseded", mutationId: "mut-dep-alpha", expectedRevision: 6 },
        SESSION_CTX
      );
      await sessionA.disable(
        { ref: derivedA, reason: "paused", mutationId: "mut-dis-alpha", expectedRevision: 7 },
        SESSION_CTX
      );
      await sessionA.enable(
        { ref: derivedA, reason: "resumed", mutationId: "mut-en-alpha", expectedRevision: 8 },
        SESSION_CTX
      );
      await assert.rejects(
        () =>
          sessionA.revokeRegistration(
            { ref: derivedA, reason: "retired", mutationId: "mut-rev-alpha", expectedRevision: 9 },
            SESSION_CTX
          ),
        (err: unknown) => err instanceof RegistryError && err.code === "not_found"
      );
      assert.equal(revised.ref.version, "1.0.1");

      // Catalog revision reflects both layers monotonically.
      const revA = await sessionA.getCatalogRevision(SESSION_CTX);
      const revB = await sessionB.getCatalogRevision(SESSION_CTX);
      assert.ok(revA > revB, `expected revA (${revA}) > revB (${revB})`);
    } finally {
      await sessionA.close();
      // Closing Session A must leave baseRegistry and Session B fully operational.
      const stillVisibleInB = await sessionB.getExact(baseRef, SESSION_CTX);
      assert.equal(stillVisibleInB.definition.skillId, "base.step");
      await sessionB.close();
      await baseRegistry.close();
    }
  });

  it("blocks base mutations, base shadowing, and stale base-registry derived leaks", async () => {
    const { baseRegistry, baseRef } = await setupBaseRegistry();

    // Plant a legacy/stale derived skill directly in baseRegistry to prove it never leaks.
    const staleDerived = await baseRegistry.createCandidate(
      {
        definition: derivedDef("legacy.shared_leak", [baseRef]),
        changeSummary: "stale deployment derived skill",
        mutationId: "mut-legacy-leak",
        expectedRevision: 0,
      },
      SESSION_CTX
    );

    const session = createSessionSkillRegistry({
      baseRegistry,
      store: createMemoryRegistryStore(),
    });
    await session.open();

    try {
      // Stale derived skill in baseRegistry is hidden from listAuthorized and getExact.
      const visible = await session.listAuthorized(
        { namespaces: ["test"], includeCandidates: true },
        SESSION_CTX
      );
      assert.deepEqual(
        visible.map((s) => `${s.kind}:${s.skillId}`),
        ["base:base.step"]
      );
      await assert.rejects(
        () => session.getExact(staleDerived.ref, SESSION_CTX),
        (err: unknown) => err instanceof RegistryError && err.code === "not_found"
      );

      // Session facade forbids registering or publishing base skills.
      await assert.rejects(
        () =>
          session.registerBase(
            {
              definition: baseDef("base.forbidden"),
              providerRegistrationRevision: "1",
              contract: { id: "test.io", version: "1" },
              implementation: {
                implementationId: "impl-forbidden",
                implementationVersion: "1.0.0",
                bindingKey: "binding:forbidden",
              },
              mutationId: "mut-reg-forbidden",
              expectedRevision: 0,
            },
            PROVIDER_CTX
          ),
        (err: unknown) => err instanceof RegistryError && err.code === "permission_denied"
      );
      await assert.rejects(
        () =>
          session.publish(
            {
              target: { type: "base", ref: baseRef },
              mutationId: "mut-pub-base-forbidden",
              expectedRevision: 3,
            },
            PROVIDER_CTX
          ),
        (err: unknown) => err instanceof RegistryError && err.code === "permission_denied"
      );

      // Derived candidate cannot shadow an existing base skill identity.
      await assert.rejects(
        () =>
          session.createCandidate(
            {
              definition: derivedDef("base.step", [baseRef]),
              changeSummary: "attempt shadow",
              mutationId: "mut-shadow",
              expectedRevision: 0,
            },
            SESSION_CTX
          ),
        (err: unknown) => err instanceof RegistryError && err.code === "identity_conflict"
      );

      // Lifecycle mutation on a base skill through session facade is rejected and does not touch baseRegistry.
      await assert.rejects(
        () =>
          session.disable(
            {
              ref: baseRef,
              reason: "attempt disable base from session",
              mutationId: "mut-disable-base",
              expectedRevision: 3,
            },
            SESSION_CTX
          ),
        (err: unknown) => err instanceof RegistryError && err.code === "permission_denied"
      );
      const baseView = await baseRegistry.getExact(baseRef, PROVIDER_CTX);
      assert.equal(baseView.releases[0]?.status, "active");
    } finally {
      await session.close();
      await baseRegistry.close();
    }
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillRegistry,
  RegistryError,
  type LockedClosureInput,
  type LockedClosureValidator,
  type RegistryContext,
  type SkillDefinitionInput,
  type SkillRegistryOptions,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

import { expectInvalidInput } from "./helpers.ts";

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

const hashedBaseDefinition = withContentHash(baseDefinition);
const baseRef: SkillRef = {
  namespace: hashedBaseDefinition.namespace,
  skillId: hashedBaseDefinition.skillId,
  version: hashedBaseDefinition.version,
  contentHash: hashedBaseDefinition.contentHash,
};

const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.evidence.validation",
    "registry.lifecycle",
  ],
  providerId: "provider-1",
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

const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.trial",
    "registry.evidence.usage",
  ],
};

const readerContext: RegistryContext = {
  actorId: "reader-1",
  source: "fixture",
  permissions: ["registry.read"],
};

const validatorContext: RegistryContext = {
  actorId: "validator-1",
  source: "fixture",
  permissions: ["registry.read", "registry.evidence.validation"],
};

function createFixtureRegistry(options: {
  lockedClosureValidator?: LockedClosureValidator;
} = {}) {
  let id = 0;
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-17T00:00:00.000Z",
    idFactory: () => `id-${(id += 1)}`,
    ...(options.lockedClosureValidator === undefined
      ? {}
      : { lockedClosureValidator: options.lockedClosureValidator }),
  });
  return registry;
}

function derivedDefinition(
  description: string,
  source: SkillRef,
  version = "1.0.0",
): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId: "harvest",
    version,
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description,
    inputContract: { id: "fixture.harvest.input", version: "1" },
    outputContract: { id: "fixture.harvest.output", version: "1" },
    execution: {
      type: "derived",
      artifact: {
        id: "fixture.harvest.ir",
        version: "1",
        content: '{"sequence":[]}',
      },
    },
    dependencyRefs: [source],
    lineage: { relation: "derived-from", sources: [source] },
  };
}

function expectCode(code: RegistryError["code"]) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RegistryError, "expected RegistryError");
    assert.equal(error.code, code);
    return true;
  };
}

function registerBase(
  registry: ReturnType<typeof createFixtureRegistry>,
  definition: SkillDefinitionInput = baseDefinition,
  context: RegistryContext = providerContext,
  mutationId = "m-register",
  expectedRevision = 0,
) {
  return registry.registerBase(
    {
      definition,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: {
        implementationId: "fixture.move.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.move",
      },
      mutationId,
      expectedRevision,
    },
    context,
  );
}

test("trusted provider registers a base Skill and exact reads work", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  const outcome = await registerBase(registry);
  assert.equal(outcome.operation, "register_base");
  assert.equal(outcome.recordIds.length, 2);

  const view = await registry.getExact(baseRef, providerContext);
  assert.equal(view.definition.kind, "base");
  assert.equal(view.baseRegistration?.providerId, "provider-1");
  assert.equal(view.releases.length, 0);
  assert.equal(view.aggregateRevision, 1);
  assert.equal(view.lifecycle[0]?.operation, "register");

  const readerView = await registry.getExact(baseRef, readerContext);
  assert.equal(readerView.baseRegistration?.status, "registered");

  const listed = await registry.listAuthorized({}, readerContext);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.kind, "base");

  await registry.close();
});

test("base registration requires trusted provider identity", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  assert.throws(
    () => registerBase(registry, baseDefinition, agentContext),
    (error: unknown) =>
      error instanceof RegistryError && error.code === "permission_denied",
    "an Agent without base.register is rejected",
  );

  assert.throws(
    () =>
      registry.registerBase(
        {
          definition: baseDefinition,
          providerRegistrationRevision: "1",
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            implementationId: "fixture.move.impl",
            implementationVersion: "1",
            bindingKey: "binding:fixture.move",
          },
          mutationId: "m-register",
          expectedRevision: 0,
        },
        {
          actorId: "provider-without-id",
          source: "fixture",
          permissions: ["registry.base.register"],
        },
      ),
    expectCode("base_registration_forbidden"),
  );

  await registry.close();
});

test("Agent candidate entry cannot create base definitions", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  assert.throws(
    () =>
      registry.createCandidate(
        {
          definition: baseDefinition,
          changeSummary: "not allowed",
          mutationId: "m-candidate",
          expectedRevision: 0,
        },
        agentContext,
      ),
    expectCode("invalid_input"),
  );

  await registry.close();
});

test("base registration is idempotent and detects payload reuse", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  const first = await registerBase(registry);
  const replay = await registerBase(registry);
  assert.deepEqual(replay, first);

  await assert.rejects(
    registry.registerBase(
      {
        definition: { ...baseDefinition, description: "Different content." },
        providerRegistrationRevision: "1",
        contract: { id: "fixture.move.exec", version: "1" },
        implementation: {
          implementationId: "fixture.move.impl",
          implementationVersion: "1",
          bindingKey: "binding:fixture.move",
        },
        mutationId: "m-register",
        expectedRevision: 1,
      },
      providerContext,
    ),
    expectCode("mutation_conflict"),
  );

  const view = await registry.getExact(baseRef, providerContext);
  assert.equal(view.aggregateRevision, 1);
  await registry.close();
});

test("stale revisions and content conflicts leave no partial state", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);

  const staleDefinition = withContentHash({
    ...baseDefinition,
    version: "1.0.1",
  });
  const staleRef: SkillRef = {
    namespace: staleDefinition.namespace,
    skillId: staleDefinition.skillId,
    version: staleDefinition.version,
    contentHash: staleDefinition.contentHash,
  };
  await assert.rejects(
    registry.registerBase(
      {
        definition: { ...baseDefinition, version: "1.0.1" },
        providerRegistrationRevision: "1",
        contract: { id: "fixture.move.exec", version: "1" },
        implementation: {
          implementationId: "fixture.move.impl",
          implementationVersion: "1",
          bindingKey: "binding:fixture.move",
        },
        mutationId: "m-register-stale",
        expectedRevision: 0,
      },
      providerContext,
    ),
    expectCode("revision_conflict"),
  );

  await assert.rejects(
    registry.getExact(staleRef, providerContext),
    expectCode("not_found"),
  );

  await assert.rejects(
    registry.registerBase(
      {
        definition: { ...baseDefinition, description: "Conflicting content." },
        providerRegistrationRevision: "1",
        contract: { id: "fixture.move.exec", version: "1" },
        implementation: {
          implementationId: "fixture.move.impl",
          implementationVersion: "1",
          bindingKey: "binding:fixture.move",
        },
        mutationId: "m-conflict",
        expectedRevision: 1,
      },
      providerContext,
    ),
    expectCode("identity_conflict"),
  );

  await registry.close();
});

test("declared content hash mismatch is rejected", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  assert.throws(
    () =>
      registry.registerBase(
        {
          definition: baseDefinition,
          providerRegistrationRevision: "1",
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            implementationId: "fixture.move.impl",
            implementationVersion: "1",
            bindingKey: "binding:fixture.move",
          },
          mutationId: "m-register",
          expectedRevision: 0,
          declaredContentHash:
            "sha256:1111111111111111111111111111111111111111111111111111111111111111",
        },
        providerContext,
      ),
    expectCode("content_hash_mismatch"),
  );

  await registry.close();
});

test("candidate creation and revision preserve immutable history", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);

  const registered = await registry.getExact(baseRef, providerContext);
  const sourceRef: SkillRef = {
    namespace: registered.definition.namespace,
    skillId: registered.definition.skillId,
    version: registered.definition.version,
    contentHash: registered.definition.contentHash,
  };

  const created = await registry.createCandidate(
    {
      definition: derivedDefinition("Harvest a block.", sourceRef),
      changeSummary: "first candidate",
      mutationId: "m-candidate-1",
      expectedRevision: 0,
    },
    agentContext,
  );
  assert.equal(created.operation, "create_candidate");

  const firstRef: SkillRef = {
    namespace: "fixture.game",
    skillId: "harvest",
    version: "1.0.0",
    contentHash: created.ref.contentHash,
  };
  const first = await registry.getCandidate(
    "fixture.game",
    "harvest",
    1,
    agentContext,
  );
  assert.equal(first.status, "open");
  assert.deepEqual(first.lineage?.sources, [sourceRef]);
  assert.equal(first.lineage?.relation, "derived-from");
  assert.deepEqual(first.validationRecordIds, []);

  const revisedDefinition = derivedDefinition(
    "Harvest a visible block.",
    sourceRef,
    "1.0.1",
  );
  const revised = await registry.reviseCandidate(
    {
      namespace: "fixture.game",
      skillId: "harvest",
      candidateRevision: 1,
      definition: revisedDefinition,
      changeSummary: "revised candidate",
      mutationId: "m-candidate-2",
      expectedRevision: 1,
      declaredContentHash: withContentHash(revisedDefinition).contentHash,
    },
    agentContext,
  );
  assert.equal(revised.operation, "revise_candidate");

  const old = await registry.getCandidate(
    "fixture.game",
    "harvest",
    1,
    agentContext,
  );
  assert.equal(old.status, "superseded");

  const second = await registry.getCandidate(
    "fixture.game",
    "harvest",
    2,
    agentContext,
  );
  assert.equal(second.status, "open");
  assert.notEqual(second.candidate.ref.contentHash, firstRef.contentHash);

  await assert.rejects(
    registry.getCandidate("fixture.game", "harvest", 2, readerContext),
    expectCode("not_found"),
    "candidate existence is not leaked to unauthorized readers",
  );

  await registry.close();
});

test("multi-source lineage preserves every exact source ref", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const scanInput: SkillDefinitionInput = {
    ...baseDefinition,
    skillId: "scan",
    description: "Scan nearby blocks.",
  };
  await registerBase(registry, scanInput, providerContext, "m-register-scan");
  const move = await registry.getExact(baseRef, providerContext);
  const scanRef: SkillRef = {
    namespace: scanInput.namespace,
    skillId: scanInput.skillId,
    version: scanInput.version,
    contentHash: withContentHash(scanInput).contentHash,
  };
  const moveRef: SkillRef = { ...baseRef };

  await registry.createCandidate(
    {
      definition: {
        kind: "derived",
        namespace: "fixture.game",
        skillId: "combine",
        version: "1.0.0",
        gameVersionRequirement: {
          type: "exact",
          scheme: "fixture-build",
          value: "r1",
        },
        description: "Combine move and scan.",
        inputContract: { id: "fixture.combine.input", version: "1" },
        outputContract: { id: "fixture.combine.output", version: "1" },
        execution: {
          type: "derived",
          artifact: {
            id: "fixture.combine.ir",
            version: "1",
            content: '{"sequence":[]}',
          },
        },
        dependencyRefs: [moveRef, scanRef],
        lineage: {
          relation: "combined-from",
          sources: [moveRef, scanRef],
        },
      },
      changeSummary: "combined candidate",
      mutationId: "m-combine",
      expectedRevision: 0,
    },
    agentContext,
  );

  const candidate = await registry.getCandidate(
    "fixture.game",
    "combine",
    1,
    agentContext,
  );
  assert.equal(candidate.lineage?.relation, "combined-from");
  assert.deepEqual(candidate.lineage?.sources, [moveRef, scanRef]);
  assert.equal(move.definition.skillId, "move");

  await registry.close();
});

test("candidate creation resolves exact dependencies and lineage", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const registered = await registry.getExact(baseRef, providerContext);
  const sourceRef: SkillRef = {
    namespace: registered.definition.namespace,
    skillId: registered.definition.skillId,
    version: registered.definition.version,
    contentHash: registered.definition.contentHash,
  };

  const missing: SkillRef = { ...sourceRef, skillId: "missing" };
  await assert.rejects(
    registry.createCandidate(
      {
        definition: derivedDefinition("Harvest a block.", missing),
        changeSummary: "bad dependency",
        mutationId: "m-bad",
        expectedRevision: 0,
      },
      agentContext,
    ),
    expectCode("not_found"),
  );

  await assert.rejects(
    registry.getCandidate("fixture.game", "harvest", 1, agentContext),
    expectCode("not_found"),
  );

  await registry.close();
});

test("evidence records bind to the exact content hash", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const registered = await registry.getExact(baseRef, providerContext);
  const sourceRef: SkillRef = {
    namespace: registered.definition.namespace,
    skillId: registered.definition.skillId,
    version: registered.definition.version,
    contentHash: registered.definition.contentHash,
  };
  const created = await registry.createCandidate(
    {
      definition: derivedDefinition("Harvest a block.", sourceRef),
      changeSummary: "first candidate",
      mutationId: "m-candidate",
      expectedRevision: 0,
    },
    agentContext,
  );

  await registry.recordValidation(
    {
      ref: created.ref,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      evidenceRefs: ["evidence:validation"],
      mutationId: "m-validation",
      expectedRevision: 1,
    },
    validatorContext,
  );

  let candidate = await registry.getCandidate(
    "fixture.game",
    "harvest",
    1,
    agentContext,
  );
  assert.equal(candidate.validationRecordIds.length, 1);

  await registry.recordTrial(
    {
      ref: created.ref,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
        environmentRevision: "env-1",
      },
      evidenceRefs: ["evidence:trial"],
      mutationId: "m-trial",
      expectedRevision: 2,
    },
    agentContext,
  );

  candidate = await registry.getCandidate(
    "fixture.game",
    "harvest",
    1,
    agentContext,
  );
  assert.equal(candidate.trialRecordIds.length, 1);

  await assert.rejects(
    registry.recordUsage(
      {
        ref: created.ref,
        releaseId: "release-missing",
        summary: "usage",
        mutationId: "m-usage",
        expectedRevision: 3,
      },
      agentContext,
    ),
    expectCode("not_found"),
  );

  await registry.close();
});

test("concurrent candidate writes conflict on the same aggregate", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const registered = await registry.getExact(baseRef, providerContext);
  const sourceRef: SkillRef = {
    namespace: registered.definition.namespace,
    skillId: registered.definition.skillId,
    version: registered.definition.version,
    contentHash: registered.definition.contentHash,
  };

  const results = await Promise.allSettled([
    registry.createCandidate(
      {
        definition: derivedDefinition("Harvest one.", sourceRef),
        changeSummary: "one",
        mutationId: "m-one",
        expectedRevision: 0,
      },
      agentContext,
    ),
    registry.createCandidate(
      {
        definition: derivedDefinition("Harvest two.", sourceRef),
        changeSummary: "two",
        mutationId: "m-two",
        expectedRevision: 0,
      },
      agentContext,
    ),
  ]);
  const fulfilled = results.filter((entry) => entry.status === "fulfilled");
  const rejected = results.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const reason = rejected[0]?.status === "rejected"
    ? rejected[0].reason
    : undefined;
  assert.ok(reason instanceof RegistryError);
  assert.equal(reason.code, "revision_conflict");

  await registry.close();
});

test("mutation receipts are actor-scoped and readable", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  const outcome = await registerBase(registry);

  const receipt = await registry.getMutation("m-register", providerContext);
  assert.deepEqual(receipt?.recordIds, outcome.recordIds);
  assert.equal(
    await registry.getMutation("m-register", agentContext),
    null,
    "another actor cannot read the provider's receipt",
  );

  await assert.rejects(
    registry.getMutation("m-register", {
      actorId: "reader-2",
      source: "fixture",
      permissions: [],
    }),
    expectCode("permission_denied"),
  );

  await registry.close();
});

test("registry lifecycle and options are validated", async () => {
  assert.throws(
    () => createSkillRegistry({} as SkillRegistryOptions),
    expectCode("invalid_input"),
  );

  const registry = createFixtureRegistry();
  await assert.rejects(
    registry.getExact(baseRef, providerContext),
    expectCode("storage_io_error"),
    "reads before open are rejected",
  );
  await registry.open();
  await assert.rejects(registry.open(), expectCode("storage_busy"));
  await registry.close();
  await registry.close();
});

test("definition kind, hashes, and input fields are validated", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);

  assert.throws(
    () =>
      registry.registerBase(
        {
          definition: derivedDefinition("derived", baseRef),
          providerRegistrationRevision: "1",
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            implementationId: "fixture.move.impl",
            implementationVersion: "1",
            bindingKey: "binding:fixture.move",
          },
          mutationId: "m-derived-base",
          expectedRevision: 0,
        },
        providerContext,
      ),
    expectCode("invalid_input"),
  );

  assert.throws(
    () =>
      registry.registerBase(
        {
          definition: baseDefinition,
          providerRegistrationRevision: "1",
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            implementationId: "fixture.move.impl",
            implementationVersion: "1",
            bindingKey: "binding:fixture.move",
          },
          mutationId: "m-bad-hash",
          expectedRevision: 0,
          declaredContentHash: "sha256:short",
        },
        providerContext,
      ),
    expectCode("invalid_input"),
  );

  assert.throws(
    () =>
      registry.reviseCandidate(
        {
          namespace: "fixture.game",
          skillId: "harvest",
          candidateRevision: 1,
          definition: baseDefinition,
          changeSummary: "base is not a candidate",
          mutationId: "m-revise-base",
          expectedRevision: 0,
        },
        agentContext,
      ),
    expectCode("invalid_input"),
  );

  assert.throws(
    () =>
      registry.reviseCandidate(
        {
          namespace: "fixture.game",
          skillId: "harvest",
          candidateRevision: 1,
          definition: {
            ...derivedDefinition("wrong identity", baseRef),
            skillId: "other",
          },
          changeSummary: "wrong identity",
          mutationId: "m-revise-other",
          expectedRevision: 0,
        },
        agentContext,
      ),
    expectCode("invalid_input"),
  );

  assert.throws(
    () =>
      registry.recordValidation(
        {
          ref: baseRef,
          validatorId: "validator",
          validatorVersion: "1",
          status: "passed",
          evidenceRefs: ["duplicate", "duplicate"],
          mutationId: "m-duplicate-evidence",
          expectedRevision: 1,
        },
        validatorContext,
      ),
    expectCode("invalid_input"),
  );

  assert.throws(
    () =>
      registry.recordValidation(
        {
          ref: baseRef,
          validatorId: "validator",
          validatorVersion: "1",
          status: "unknown",
          mutationId: "m-validation",
          expectedRevision: 0,
        } as never,
        validatorContext,
      ),
    expectCode("invalid_input"),
  );

  assert.throws(
    () =>
      registry.recordTrial(
        {
          ref: baseRef,
          outcome: "unknown",
          environment: {
            gameVersion: { scheme: "fixture-build", value: "r1" },
          },
          mutationId: "m-trial",
          expectedRevision: 0,
        } as never,
        agentContext,
      ),
    expectCode("invalid_input"),
  );

  await assert.rejects(
    registry.getCandidate("fixture.game", "move", 0, agentContext),
    expectCode("invalid_input"),
  );

  await assert.rejects(
    registry.getExact(baseRef, {
      actorId: "reader",
      source: "fixture",
      permissions: ["registry.read"],
      readableNamespaces: ["other.game"],
    }),
    expectCode("not_found"),
  );

  await assert.rejects(
    registry.getExact(baseRef, {
      actorId: "reader",
      source: "fixture",
      permissions: ["registry.nope"],
    } as never),
    expectCode("invalid_input"),
  );

  await assert.rejects(
    registry.registerBase(
      {
        definition: baseDefinition,
        providerRegistrationRevision: "1",
        contract: { id: "fixture.move.exec", version: "1" },
        implementation: {
          implementationId: "fixture.move.impl",
          implementationVersion: "1",
          bindingKey: "binding:fixture.move",
        },
        mutationId: "m-declared",
        expectedRevision: 1,
        declaredContentHash: hashedBaseDefinition.contentHash,
      },
      providerContext,
    ),
    expectCode("identity_conflict"),
    "a duplicate exact registration is rejected",
  );

  await registry.close();
});

test("draft visibility and authorized listing follow the context", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const registered = await registry.getExact(baseRef, providerContext);
  const sourceRef: SkillRef = {
    namespace: registered.definition.namespace,
    skillId: registered.definition.skillId,
    version: registered.definition.version,
    contentHash: registered.definition.contentHash,
  };
  const baseListing = await registry.listAuthorized(
    { includeCandidates: true },
    agentContext,
  );
  assert.equal(baseListing.length, 1);
  assert.equal(
    baseListing[0]?.candidateRevision,
    undefined,
    "a base without candidates has no candidate revision",
  );

  const draftDefinition = derivedDefinition("Harvest a block.", sourceRef);
  const created = await registry.createCandidate(
    {
      definition: draftDefinition,
      changeSummary: "draft",
      mutationId: "m-candidate",
      expectedRevision: 0,
      declaredContentHash: withContentHash(draftDefinition).contentHash,
    },
    agentContext,
  );

  await assert.rejects(
    registry.getExact(created.ref, readerContext),
    expectCode("not_found"),
    "a candidate definition is hidden from plain readers",
  );
  const visible = await registry.getExact(created.ref, agentContext);
  assert.equal(visible.definition.kind, "derived");

  await assert.rejects(
    registry.listAuthorized(
      { includeCandidates: "yes" } as never,
      readerContext,
    ),
    expectCode("invalid_input"),
  );

  const scopedOut = await registry.listAuthorized(
    { namespaces: ["other.game"] },
    readerContext,
  );
  assert.deepEqual(scopedOut, []);

  const baseOnly = await registry.listAuthorized({}, readerContext);
  assert.equal(baseOnly.length, 1);

  const withCandidates = await registry.listAuthorized(
    { includeCandidates: true },
    agentContext,
  );
  assert.equal(withCandidates.length, 2);
  const derivedSummary = withCandidates.find(
    (entry) => entry.skillId === "harvest",
  );
  assert.equal(derivedSummary?.candidateRevision, 1);

  const hiddenCandidates = await registry.listAuthorized(
    { includeCandidates: true },
    readerContext,
  );
  assert.equal(hiddenCandidates.length, 1);

  const writerOnly = await registry.listAuthorized(
    { includeCandidates: true },
    {
      actorId: "agent-1",
      source: "fixture",
      permissions: ["registry.read", "registry.candidate.write"],
    },
  );
  assert.equal(writerOnly.length, 2);

  await registry.close();
});

test("revision conflicts distinguish missing, superseded, and non-head candidates", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const registered = await registry.getExact(baseRef, providerContext);
  const sourceRef: SkillRef = {
    namespace: registered.definition.namespace,
    skillId: registered.definition.skillId,
    version: registered.definition.version,
    contentHash: registered.definition.contentHash,
  };

  await assert.rejects(
    registry.reviseCandidate(
      {
        namespace: "fixture.game",
        skillId: "harvest",
        candidateRevision: 5,
        definition: derivedDefinition("missing", sourceRef),
        changeSummary: "missing",
        mutationId: "m-missing",
        expectedRevision: 0,
      },
      agentContext,
    ),
    expectCode("not_found"),
  );

  await registry.createCandidate(
    {
      definition: derivedDefinition("one", sourceRef),
      changeSummary: "one",
      mutationId: "m-one",
      expectedRevision: 0,
    },
    agentContext,
  );
  await registry.reviseCandidate(
    {
      namespace: "fixture.game",
      skillId: "harvest",
      candidateRevision: 1,
      definition: derivedDefinition("two", sourceRef, "1.0.1"),
      changeSummary: "two",
      mutationId: "m-two",
      expectedRevision: 1,
    },
    agentContext,
  );

  await assert.rejects(
    registry.reviseCandidate(
      {
        namespace: "fixture.game",
        skillId: "harvest",
        candidateRevision: 1,
        definition: derivedDefinition("three", sourceRef, "1.0.2"),
        changeSummary: "superseded",
        mutationId: "m-three",
        expectedRevision: 2,
      },
      agentContext,
    ),
    expectCode("candidate_state_conflict"),
  );

  await assert.rejects(
    registry.createCandidate(
      {
        definition: derivedDefinition("four", sourceRef, "2.0.0"),
        changeSummary: "four",
        mutationId: "m-four",
        expectedRevision: 2,
      },
      agentContext,
    ),
    expectCode("candidate_state_conflict"),
    "a second create must use reviseCandidate",
  );

  await registry.close();
});

test("evidence for unknown exact definitions is rejected", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  const missing: SkillRef = { ...baseRef, skillId: "missing" };

  await assert.rejects(
    registry.recordValidation(
      {
        ref: missing,
        validatorId: "validator",
        validatorVersion: "1",
        status: "passed",
        mutationId: "m-validation",
        expectedRevision: 0,
      },
      validatorContext,
    ),
    expectCode("not_found"),
  );

  await assert.rejects(
    registry.recordTrial(
      {
        ref: missing,
        outcome: "observed",
        environment: {
          gameVersion: { scheme: "fixture-build", value: "r1" },
        },
        mutationId: "m-trial",
        expectedRevision: 0,
      },
      agentContext,
    ),
    expectCode("not_found"),
  );

  await registry.close();
});

test("registry close drains an in-flight mutation", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const registered = await registry.getExact(baseRef, providerContext);
  const sourceRef: SkillRef = {
    namespace: registered.definition.namespace,
    skillId: registered.definition.skillId,
    version: registered.definition.version,
    contentHash: registered.definition.contentHash,
  };

  const mutation = registry.createCandidate(
    {
      definition: derivedDefinition("Harvest a block.", sourceRef),
      changeSummary: "drain",
      mutationId: "m-drain",
      expectedRevision: 0,
    },
    agentContext,
  );
  const closing = registry.close();
  const outcome = await mutation;
  await closing;
  assert.equal(outcome.operation, "create_candidate");
});

async function baseSourceRef(
  registry: ReturnType<typeof createFixtureRegistry>,
): Promise<SkillRef> {
  const view = await registry.getExact(baseRef, providerContext);
  return {
    namespace: view.definition.namespace,
    skillId: view.definition.skillId,
    version: view.definition.version,
    contentHash: view.definition.contentHash,
  };
}

async function recordPassedValidation(
  registry: ReturnType<typeof createFixtureRegistry>,
  ref: SkillRef,
  expectedRevision: number,
  mutationId = "m-validation",
) {
  return registry.recordValidation(
    {
      ref,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      evidenceRefs: ["evidence:validation"],
      mutationId,
      expectedRevision,
    },
    validatorContext,
  );
}

async function recordObservedTrial(
  registry: ReturnType<typeof createFixtureRegistry>,
  ref: SkillRef,
  expectedRevision: number,
  mutationId = "m-trial",
) {
  return registry.recordTrial(
    {
      ref,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
        environmentRevision: "env-1",
      },
      evidenceRefs: ["evidence:trial"],
      mutationId,
      expectedRevision,
    },
    agentContext,
  );
}

test("publish base controls the default pointer and lifecycle", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  await recordPassedValidation(registry, baseRef, 1);

  const published = await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      policyRef: "policy:default",
      mutationId: "m-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );
  assert.equal(published.operation, "publish");
  const releaseId = published.recordIds[0]!;

  let view = await registry.getExact(baseRef, readerContext);
  assert.equal(view.releases.length, 1);
  assert.equal(view.releases[0]?.status, "active");
  assert.equal(view.defaultReleaseId, releaseId);
  assert.deepEqual(view.releases[0]?.validationRecordIds, [
    "validation:id-1",
  ]);
  assert.deepEqual(view.releases[0]?.trialRecordIds, []);

  const replay = await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      policyRef: "policy:default",
      mutationId: "m-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );
  assert.deepEqual(replay, published);

  await registry.deprecate(
    {
      ref: baseRef,
      reason: "superseded",
      mutationId: "m-deprecate",
      expectedRevision: 3,
    },
    lifecycleContext,
  );
  view = await registry.getExact(baseRef, readerContext);
  assert.equal(view.releases[0]?.status, "deprecated");
  assert.equal(view.defaultReleaseId, null);
  assert.equal(view.lifecycle.at(-1)?.operation, "deprecate");
  assert.equal(view.lifecycle.at(-1)?.reason, "superseded");

  await registry.disable(
    {
      ref: baseRef,
      reason: "temporary fault",
      mutationId: "m-disable",
      expectedRevision: 4,
    },
    lifecycleContext,
  );
  view = await registry.getExact(baseRef, readerContext);
  assert.equal(view.releases[0]?.status, "disabled");

  await assert.rejects(
    registry.revokeRegistration(
      {
        ref: baseRef,
        reason: "not my registration",
        mutationId: "m-revoke-wrong",
        expectedRevision: 5,
      },
      {
        actorId: "other-provider",
        source: "fixture",
        permissions: ["registry.lifecycle"],
        providerId: "other-provider",
      },
    ),
    expectCode("permission_denied"),
  );

  await registry.revokeRegistration(
    {
      ref: baseRef,
      reason: "withdrawn",
      mutationId: "m-revoke",
      expectedRevision: 5,
    },
    providerContext,
  );
  view = await registry.getExact(baseRef, readerContext);
  assert.equal(view.baseRegistration?.status, "revoked");
  assert.equal(view.releases[0]?.status, "revoked");
  assert.equal(view.defaultReleaseId, null);

  await assert.rejects(
    registry.revokeRegistration(
      {
        ref: baseRef,
        reason: "again",
        mutationId: "m-revoke-2",
        expectedRevision: 6,
      },
      providerContext,
    ),
    expectCode("release_conflict"),
  );

  await assert.rejects(
    registry.disable(
      {
        ref: baseRef,
        reason: "already revoked",
        mutationId: "m-disable-after-revoke",
        expectedRevision: 6,
      },
      lifecycleContext,
    ),
    expectCode("release_conflict"),
  );

  await registry.close();
});

test("revoking one version preserves another version's default pointer", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  await recordPassedValidation(registry, baseRef, 1);
  await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      mutationId: "m-publish-v1",
      expectedRevision: 2,
    },
    publisherContext,
  );

  const v2Input: SkillDefinitionInput = {
    ...baseDefinition,
    version: "1.0.1",
    description: "Move to a block, version two.",
  };
  const v2Ref: SkillRef = {
    namespace: v2Input.namespace,
    skillId: v2Input.skillId,
    version: v2Input.version,
    contentHash: withContentHash(v2Input).contentHash,
  };
  await registerBase(
    registry,
    v2Input,
    providerContext,
    "m-register-v2",
    3,
  );
  await recordPassedValidation(registry, v2Ref, 4, "m-validation-v2");
  const v2Publish = await registry.publish(
    {
      target: { type: "base", ref: v2Ref },
      mutationId: "m-publish-v2",
      expectedRevision: 5,
    },
    publisherContext,
  );
  const v2ReleaseId = v2Publish.recordIds[0]!;

  await registry.revokeRegistration(
    {
      ref: baseRef,
      reason: "withdraw version one",
      mutationId: "m-revoke-v1",
      expectedRevision: 6,
    },
    providerContext,
  );

  const v2View = await registry.getExact(v2Ref, readerContext);
  assert.equal(v2View.defaultReleaseId, v2ReleaseId);
  assert.equal(v2View.releases[0]?.status, "active");

  const v1View = await registry.getExact(baseRef, readerContext);
  assert.equal(v1View.baseRegistration?.status, "revoked");

  await assert.rejects(
    registry.publish(
      {
        target: { type: "base", ref: baseRef },
        mutationId: "m-publish-revoked",
        expectedRevision: 7,
      },
      publisherContext,
    ),
    expectCode("release_conflict"),
    "a revoked registration cannot be published",
  );

  await registry.revokeRegistration(
    {
      ref: v2Ref,
      reason: "withdraw version two",
      mutationId: "m-revoke-v2",
      expectedRevision: 7,
    },
    providerContext,
  );
  const revokedV2 = await registry.getExact(v2Ref, readerContext);
  assert.equal(revokedV2.defaultReleaseId, null);
  assert.equal(revokedV2.releases[0]?.status, "revoked");

  await registry.close();
});

test("disable rejects a derived ref without a release or registration", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);
  const source = await baseSourceRef(registry);
  const created = await registry.createCandidate(
    {
      definition: derivedDefinition("no release", source),
      changeSummary: "no release",
      mutationId: "m-candidate",
      expectedRevision: 0,
    },
    agentContext,
  );

  await assert.rejects(
    registry.disable(
      {
        ref: created.ref,
        reason: "missing target",
        mutationId: "m-disable",
        expectedRevision: 1,
      },
      lifecycleContext,
    ),
    expectCode("not_found"),
  );

  await registry.close();
});

test("base registration can be disabled without a release", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);

  await registry.disable(
    {
      ref: baseRef,
      reason: "maintenance",
      mutationId: "m-disable-registration",
      expectedRevision: 1,
    },
    lifecycleContext,
  );

  const view = await registry.getExact(baseRef, readerContext);
  assert.equal(view.baseRegistration?.status, "disabled");
  assert.equal(view.releases.length, 0);

  await assert.rejects(
    registry.disable(
      {
        ref: baseRef,
        reason: "again",
        mutationId: "m-disable-again",
        expectedRevision: 2,
      },
      lifecycleContext,
    ),
    expectCode("release_conflict"),
  );

  await registry.close();
});

test("publish and lifecycle operations require existing targets", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  assert.throws(
    () =>
      registry.publish(
        {
          target: { type: "unknown" } as never,
          mutationId: "m-publish",
          expectedRevision: 0,
        },
        publisherContext,
      ),
    expectCode("invalid_input"),
  );

  await assert.rejects(
    registry.deprecate(
      {
        ref: baseRef,
        reason: "missing",
        mutationId: "m-deprecate",
        expectedRevision: 0,
      },
      lifecycleContext,
    ),
    expectCode("not_found"),
  );

  await assert.rejects(
    registry.revokeRegistration(
      {
        ref: baseRef,
        reason: "missing",
        mutationId: "m-revoke",
        expectedRevision: 0,
      },
      providerContext,
    ),
    expectCode("not_found"),
  );

  await assert.rejects(
    registry.publish(
      {
        target: { type: "base", ref: baseRef },
        mutationId: "m-publish",
        expectedRevision: 0,
      },
      publisherContext,
    ),
    expectCode("not_found"),
  );

  await assert.rejects(
    registry.publish(
      {
        target: {
          type: "candidate",
          namespace: "fixture.game",
          skillId: "harvest",
          candidateRevision: 9,
        },
        mutationId: "m-publish-missing-candidate",
        expectedRevision: 0,
      },
      publisherContext,
    ),
    expectCode("not_found"),
  );

  await registry.close();
});

test("derived publish enforces evidence and locked closure", async () => {
  const captured: LockedClosureInput[] = [];
  const registry = createFixtureRegistry({
    lockedClosureValidator: {
      validate(input) {
        captured.push(input);
        return { status: "valid" };
      },
    },
  });
  await registry.open();
  await registerBase(registry);
  const source = await baseSourceRef(registry);
  const created = await registry.createCandidate(
    {
      definition: derivedDefinition("Harvest a block.", source),
      changeSummary: "candidate",
      mutationId: "m-candidate",
      expectedRevision: 0,
    },
    agentContext,
  );

  await assert.rejects(
    registry.publish(
      {
        target: { type: "base", ref: created.ref },
        mutationId: "m-publish-derived-as-base",
        expectedRevision: 1,
      },
      publisherContext,
    ),
    expectCode("not_found"),
    "a derived definition has no base registration",
  );

  await recordPassedValidation(registry, created.ref, 1);
  await recordObservedTrial(registry, created.ref, 2);

  assert.throws(
    () =>
      registry.publish(
        {
          target: {
            type: "candidate",
            namespace: "fixture.game",
            skillId: "harvest",
            candidateRevision: 1,
          },
          mutationId: "m-publish-denied",
          expectedRevision: 3,
        },
        lifecycleContext,
      ),
    expectCode("permission_denied"),
    "publish requires the trusted publish permission",
  );

  const published = await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: "fixture.game",
        skillId: "harvest",
        candidateRevision: 1,
      },
      policyRef: "policy:derived",
      mutationId: "m-publish",
      expectedRevision: 3,
    },
    publisherContext,
  );
  assert.equal(published.operation, "publish");
  const releaseId = published.recordIds[0]!;

  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0]?.root, created.ref);
  assert.deepEqual(captured[0]?.dependencies, [source]);
  assert.deepEqual(captured[0]?.gameVersionRequirement, {
    type: "one_of",
    scheme: "fixture-build",
    values: ["r1", "r2"],
  });

  const view = await registry.getExact(created.ref, readerContext);
  assert.equal(view.releases[0]?.origin.type, "candidate");
  assert.equal(view.releases[0]?.policyRef, "policy:derived");
  assert.deepEqual(view.releases[0]?.dependencyLock, [source]);
  assert.equal(view.defaultReleaseId, releaseId);
  const publishLifecycle = view.lifecycle.find(
    (record) => record.operation === "publish",
  );
  assert.deepEqual(
    publishLifecycle?.evidenceRefs,
    [
      ...(view.releases[0]?.validationRecordIds ?? []),
      ...(view.releases[0]?.trialRecordIds ?? []),
    ],
    "publish lifecycle evidence includes validation and trial references",
  );

  const usage = await registry.recordUsage(
    {
      ref: created.ref,
      releaseId,
      executionId: "exec-1",
      summary: "used",
      mutationId: "m-usage",
      expectedRevision: 4,
    },
    agentContext,
  );
  assert.equal(usage.operation, "record_usage");

  await assert.rejects(
    registry.recordUsage(
      {
        ref: baseRef,
        releaseId,
        summary: "wrong ref",
        mutationId: "m-usage-mismatch",
        expectedRevision: 1,
      },
      agentContext,
    ),
    expectCode("evidence_mismatch"),
  );

  await assert.rejects(
    registry.publish(
      {
        target: { type: "base", ref: baseRef },
        mutationId: "m-publish-base-without-evidence",
        expectedRevision: 1,
      },
      publisherContext,
    ),
    expectCode("evidence_missing"),
  );

  await assert.rejects(
    registry.publish(
      {
        target: {
          type: "candidate",
          namespace: "fixture.game",
          skillId: "harvest",
          candidateRevision: 1,
        },
        mutationId: "m-publish-duplicate",
        expectedRevision: 5,
      },
      publisherContext,
    ),
    expectCode("release_conflict"),
  );

  await registry.close();
});

test("publish gates distinguish missing, unavailable, and failed closure", async () => {
  const publishCandidate = async (
    registry: ReturnType<typeof createFixtureRegistry>,
    expectedRevision: number,
    mutationId: string,
    skillId = "harvest",
  ) =>
    registry.publish(
      {
        target: {
          type: "candidate",
          namespace: "fixture.game",
          skillId,
          candidateRevision: 1,
        },
        mutationId,
        expectedRevision,
      },
      publisherContext,
    );

  {
    const registry = createFixtureRegistry();
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const created = await registry.createCandidate(
      {
        definition: derivedDefinition("no validator", source),
        changeSummary: "no validator",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await recordPassedValidation(registry, created.ref, 1);
    await recordObservedTrial(registry, created.ref, 2);
    await assert.rejects(
      publishCandidate(registry, 3, "m-publish"),
      expectCode("dependency_validation_unavailable"),
    );
    await registry.close();
  }

  for (const [id, result, code] of [
    ["unavailable", { status: "unavailable", reason: "resolver down" }, "dependency_validation_unavailable"],
    ["invalid", { status: "invalid", diagnostics: ["cycle"] }, "dependency_validation_failed"],
    ["malformed", undefined, "dependency_validation_unavailable"],
    ["unexpected", { status: "weird" }, "dependency_validation_unavailable"],
    ["invalid-malformed", { status: "invalid" }, "dependency_validation_unavailable"],
    ["unavailable-malformed", { status: "unavailable" }, "dependency_validation_unavailable"],
  ] as const) {
    const registry = createFixtureRegistry({
      lockedClosureValidator: { validate: () => result as never },
    });
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const created = await registry.createCandidate(
      {
        definition: derivedDefinition(`closure ${id}`, source),
        changeSummary: id,
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await recordPassedValidation(registry, created.ref, 1);
    await recordObservedTrial(registry, created.ref, 2);
    await assert.rejects(
      publishCandidate(registry, 3, "m-publish"),
      expectCode(code),
      id,
    );
    await registry.close();
  }

  {
    const registry = createFixtureRegistry({
      lockedClosureValidator: {
        validate() {
          throw new Error("validator crashed");
        },
      },
    });
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const created = await registry.createCandidate(
      {
        definition: derivedDefinition("throwing validator", source),
        changeSummary: "throwing",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await recordPassedValidation(registry, created.ref, 1);
    await recordObservedTrial(registry, created.ref, 2);
    await assert.rejects(
      publishCandidate(registry, 3, "m-publish"),
      expectCode("dependency_validation_unavailable"),
    );
    await registry.close();
  }

  {
    const registry = createFixtureRegistry({
      lockedClosureValidator: { validate: () => ({ status: "valid" }) },
    });
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const created = await registry.createCandidate(
      {
        definition: derivedDefinition("no validation", source),
        changeSummary: "no validation",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await recordObservedTrial(registry, created.ref, 1);
    await assert.rejects(
      publishCandidate(registry, 2, "m-publish"),
      expectCode("evidence_missing"),
    );
    await registry.close();
  }

  {
    const registry = createFixtureRegistry({
      lockedClosureValidator: { validate: () => ({ status: "valid" }) },
    });
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const created = await registry.createCandidate(
      {
        definition: derivedDefinition("no trial", source),
        changeSummary: "no trial",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await recordPassedValidation(registry, created.ref, 1);
    await assert.rejects(
      publishCandidate(registry, 2, "m-publish"),
      expectCode("evidence_missing"),
    );
    await registry.close();
  }

  {
    const registry = createFixtureRegistry({
      lockedClosureValidator: { validate: () => ({ status: "valid" }) },
    });
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const created = await registry.createCandidate(
      {
        definition: derivedDefinition("failed trial", source),
        changeSummary: "failed trial",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await recordPassedValidation(registry, created.ref, 1);
    await registry.recordTrial(
      {
        ref: created.ref,
        outcome: "failed",
        environment: {
          gameVersion: { scheme: "fixture-build", value: "r1" },
        },
        mutationId: "m-trial-failed",
        expectedRevision: 2,
      },
      agentContext,
    );
    await assert.rejects(
      publishCandidate(registry, 3, "m-publish"),
      expectCode("evidence_missing"),
      "a failed trial must not authorize a derived release",
    );
    await registry.close();
  }

  {
    const registry = createFixtureRegistry({
      lockedClosureValidator: { validate: () => ({ status: "valid" }) },
    });
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const created = await registry.createCandidate(
      {
        definition: derivedDefinition("failed validation", source),
        changeSummary: "failed validation",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await registry.recordValidation(
      {
        ref: created.ref,
        validatorId: "validator-1",
        validatorVersion: "1",
        status: "failed",
        evidenceRefs: ["evidence:failed"],
        mutationId: "m-validation-failed",
        expectedRevision: 1,
      },
      validatorContext,
    );
    await recordObservedTrial(registry, created.ref, 2);
    await assert.rejects(
      publishCandidate(registry, 3, "m-publish"),
      expectCode("evidence_missing"),
      "a failed validation must not authorize a release",
    );
    await registry.close();
  }

  {
    let calls = 0;
    const registry = createFixtureRegistry({
      lockedClosureValidator: {
        validate() {
          calls += 1;
          return { status: "valid" };
        },
      },
    });
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    const noDependency = derivedDefinition("no dependency", source);
    const created = await registry.createCandidate(
      {
        definition: { ...noDependency, dependencyRefs: [] },
        changeSummary: "no dependency",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await recordPassedValidation(registry, created.ref, 1);
    await recordObservedTrial(registry, created.ref, 2);
    await publishCandidate(registry, 3, "m-publish");
    assert.equal(calls, 0, "an empty dependency set needs no closure gate");
    await registry.close();
  }

  {
    const registry = createFixtureRegistry();
    await registry.open();
    await registerBase(registry);
    await assert.rejects(
      registry.publish(
        {
          target: { type: "base", ref: baseRef },
          mutationId: "m-publish",
          expectedRevision: 1,
        },
        publisherContext,
      ),
      expectCode("evidence_missing"),
    );
    await registry.close();
  }

  {
    const registry = createFixtureRegistry();
    await registry.open();
    await registerBase(registry);
    const source = await baseSourceRef(registry);
    await registry.createCandidate(
      {
        definition: derivedDefinition("publish old head", source),
        changeSummary: "one",
        mutationId: "m-candidate",
        expectedRevision: 0,
      },
      agentContext,
    );
    await registry.reviseCandidate(
      {
        namespace: "fixture.game",
        skillId: "harvest",
        candidateRevision: 1,
        definition: derivedDefinition("publish new head", source, "1.0.1"),
        changeSummary: "two",
        mutationId: "m-revise",
        expectedRevision: 1,
      },
      agentContext,
    );
    await assert.rejects(
      publishCandidate(registry, 2, "m-publish"),
      expectCode("candidate_state_conflict"),
    );
    await registry.close();
  }
});

test("invalid input is rejected before any state change", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  expectInvalidInput(
    () =>
      registry.registerBase(
        {
          definition: baseDefinition,
          providerRegistrationRevision: "",
          contract: { id: "fixture.move.exec", version: "1" },
          implementation: {
            implementationId: "fixture.move.impl",
            implementationVersion: "1",
            bindingKey: "binding:fixture.move",
          },
          mutationId: "m-register",
          expectedRevision: 0,
        },
        providerContext,
      ),
    "empty provider registration revision",
  );

  await assert.rejects(
    registry.getExact(baseRef, providerContext),
    expectCode("not_found"),
  );

  await registry.close();
});

test("catalog revision requires read and advances with committed mutations", async () => {
  const registry = createFixtureRegistry();
  await registry.open();

  assert.equal(await registry.getCatalogRevision(readerContext), 0);
  await registerBase(registry);
  assert.equal(await registry.getCatalogRevision(readerContext), 1);

  await assert.rejects(
    registry.getCatalogRevision({
      actorId: "reader-2",
      source: "fixture",
      permissions: [],
    }),
    expectCode("permission_denied"),
  );

  await registry.close();
});

test("candidate summaries report only a caller-visible head", async () => {
  const registry = createFixtureRegistry();
  await registry.open();
  await registerBase(registry);

  const creatorA: RegistryContext = {
    actorId: "creator-a",
    source: "fixture",
    permissions: ["registry.read", "registry.candidate.write"],
  };
  const creatorB: RegistryContext = {
    actorId: "creator-b",
    source: "fixture",
    permissions: ["registry.read", "registry.candidate.write"],
  };
  const definition = derivedDefinition("same content", baseRef);
  const ref = {
    namespace: definition.namespace,
    skillId: definition.skillId,
    version: definition.version,
    contentHash: withContentHash(definition).contentHash,
  };

  await registry.createCandidate(
    {
      definition,
      changeSummary: "creator A draft",
      mutationId: "m-shared-1",
      expectedRevision: 0,
    },
    creatorA,
  );
  await registry.reviseCandidate(
    {
      namespace: ref.namespace,
      skillId: ref.skillId,
      candidateRevision: 1,
      definition,
      changeSummary: "creator B revision",
      mutationId: "m-shared-2",
      expectedRevision: 1,
    },
    creatorB,
  );

  const summariesA = await registry.listAuthorized(
    { includeCandidates: true },
    creatorA,
  );
  assert.equal(
    summariesA.find((summary) => summary.skillId === "harvest")
      ?.candidateRevision,
    1,
    "creator A sees their own revision, not another actor's head",
  );

  const summariesB = await registry.listAuthorized(
    { includeCandidates: true },
    creatorB,
  );
  assert.equal(
    summariesB.find((summary) => summary.skillId === "harvest")
      ?.candidateRevision,
    2,
  );

  const summariesReader = await registry.listAuthorized(
    { includeCandidates: true },
    agentContext,
  );
  assert.equal(
    summariesReader.find((summary) => summary.skillId === "harvest")
      ?.candidateRevision,
    2,
    "candidate.read sees the true head",
  );

  await assert.rejects(
    registry.getCandidate(ref.namespace, ref.skillId, 2, creatorA),
    expectCode("not_found"),
  );

  await registry.close();
});

test("enable reactivates disabled releases and base registrations while refusing active or revoked targets", async () => {
  const store = createMemoryRegistryStore();
  const registry = createSkillRegistry({ store });
  await registry.open();

  await registerBase(registry);
  await registry.recordValidation(
    {
      ref: baseRef,
      validatorId: "validator",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-enable-val",
      expectedRevision: 1,
    },
    validatorContext,
  );
  await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      mutationId: "m-enable-pub",
      expectedRevision: 2,
    },
    publisherContext,
  );
  await registry.disable(
    {
      ref: baseRef,
      reason: "package_uninstalled",
      mutationId: "m-enable-dis",
      expectedRevision: 3,
    },
    lifecycleContext,
  );

  const disabledView = await registry.getExact(baseRef, readerContext);
  assert.equal(disabledView.releases[0]?.status, "disabled");
  assert.equal(disabledView.defaultReleaseId, null);

  // Missing registry.lifecycle permission fails closed.
  await assert.rejects(
    async () =>
      registry.enable(
        {
          ref: baseRef,
          reason: "unauthorized",
          mutationId: "m-enable-unauth",
          expectedRevision: disabledView.aggregateRevision,
        },
        readerContext,
      ),
    expectCode("permission_denied"),
  );

  // Reactivating a disabled release restores active status and defaultReleaseId.
  await registry.enable(
    {
      ref: baseRef,
      reason: "package_reinstalled",
      mutationId: "m-enable-ok",
      expectedRevision: disabledView.aggregateRevision,
    },
    lifecycleContext,
  );
  const reactivated = await registry.getExact(baseRef, readerContext);
  assert.equal(reactivated.releases[0]?.status, "active");
  assert.equal(reactivated.defaultReleaseId, reactivated.releases[0]?.releaseId);
  assert.equal(reactivated.lifecycle.at(-1)?.operation, "enable");
  assert.equal(reactivated.lifecycle.at(-1)?.fromStatus, "disabled");
  assert.equal(reactivated.lifecycle.at(-1)?.toStatus, "active");

  // Re-enabling an already active release fails with release_conflict.
  await assert.rejects(
    registry.enable(
      {
        ref: baseRef,
        reason: "already_active",
        mutationId: "m-enable-dup",
        expectedRevision: reactivated.aggregateRevision,
      },
      lifecycleContext,
    ),
    expectCode("release_conflict"),
  );

  // Re-enabling a deprecated release fails with release_conflict.
  await registry.deprecate(
    {
      ref: baseRef,
      reason: "mark_deprecated",
      mutationId: "m-enable-dep",
      expectedRevision: reactivated.aggregateRevision,
    },
    lifecycleContext,
  );
  const deprecatedView = await registry.getExact(baseRef, readerContext);
  await assert.rejects(
    registry.enable(
      {
        ref: baseRef,
        reason: "cannot_enable_deprecated",
        mutationId: "m-enable-from-dep",
        expectedRevision: deprecatedView.aggregateRevision,
      },
      lifecycleContext,
    ),
    expectCode("release_conflict"),
  );

  // Revoked base registration and release can never be re-enabled.
  await registry.revokeRegistration(
    {
      ref: baseRef,
      reason: "permanently_revoked",
      mutationId: "m-enable-rev",
      expectedRevision: deprecatedView.aggregateRevision,
    },
    lifecycleContext,
  );
  const revokedView = await registry.getExact(baseRef, readerContext);
  await assert.rejects(
    registry.enable(
      {
        ref: baseRef,
        reason: "cannot_restore_revoked",
        mutationId: "m-enable-after-rev",
        expectedRevision: revokedView.aggregateRevision,
      },
      lifecycleContext,
    ),
    expectCode("release_conflict"),
  );

  // Disabled unpublished base registration can also be re-enabled back to registered.
  const unpublishedDef = {
    ...baseDefinition,
    skillId: "unpublished_move",
  } satisfies SkillDefinitionInput;
  const unpublishedHashed = withContentHash(unpublishedDef);
  const unpublishedRef: SkillRef = {
    namespace: unpublishedHashed.namespace,
    skillId: unpublishedHashed.skillId,
    version: unpublishedHashed.version,
    contentHash: unpublishedHashed.contentHash,
  };
  await registry.registerBase(
    {
      definition: unpublishedDef,
      providerRegistrationRevision: "rev-unpub",
      contract: unpublishedDef.execution.contract,
      implementation: {
        bindingKey: "fixture/unpublished_move",
        implementationId: "fixture.impl",
        implementationVersion: "1.0.0",
      },
      mutationId: "m-unpub-reg",
      expectedRevision: 0,
    },
    providerContext,
  );
  await registry.disable(
    {
      ref: unpublishedRef,
      reason: "package_uninstalled",
      mutationId: "m-unpub-dis",
      expectedRevision: 1,
    },
    lifecycleContext,
  );
  assert.equal(
    (await registry.getExact(unpublishedRef, readerContext)).baseRegistration?.status,
    "disabled",
  );
  await registry.enable(
    {
      ref: unpublishedRef,
      reason: "package_reinstalled",
      mutationId: "m-unpub-en",
      expectedRevision: 2,
    },
    lifecycleContext,
  );
  const restoredReg = await registry.getExact(unpublishedRef, readerContext);
  assert.equal(restoredReg.baseRegistration?.status, "registered");
  assert.equal(restoredReg.lifecycle.at(-1)?.operation, "enable");
  assert.equal(restoredReg.lifecycle.at(-1)?.toStatus, "registered");

  await registry.close();

  // State round-trip validation accepts persisted "enable" lifecycle records.
  const reopened = createSkillRegistry({ store });
  await reopened.open();
  const reloaded = await reopened.getExact(unpublishedRef, readerContext);
  assert.equal(reloaded.baseRegistration?.status, "registered");
  await reopened.close();
});

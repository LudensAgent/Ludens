import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludens/capabilities/contracts";
import {
  createSkillRegistry,
  RegistryError,
  type RegistryContext,
  type SkillDefinitionInput,
  type SkillRegistryOptions,
} from "@ludens/capabilities/registry";
import { withContentHash } from "@ludens/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludens/capabilities/storage/memory-store";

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
  ],
  providerId: "provider-1",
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

function createFixtureRegistry() {
  let id = 0;
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-17T00:00:00.000Z",
    idFactory: () => `id-${(id += 1)}`,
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
      expectedRevision: 0,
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

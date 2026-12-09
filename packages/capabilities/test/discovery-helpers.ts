import assert from "node:assert/strict";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillDiscovery,
  SkillDiscoveryError,
  type SkillDiscovery,
  type SkillDiscoveryContext,
  type SkillDiscoveryPage,
} from "@ludensagent/capabilities/discovery";
import {
  createSkillRegistry,
  type RegistryContext,
  type RegistrySkillSummary,
  type SkillDefinitionInput,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

export const providerContext: RegistryContext = {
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

export const publisherContext: RegistryContext = {
  actorId: "publisher-1",
  source: "fixture",
  permissions: ["registry.read", "registry.publish"],
};

export const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.trial",
  ],
};

export const creatorContext: RegistryContext = {
  actorId: "creator-1",
  source: "fixture",
  permissions: ["registry.read", "registry.candidate.write"],
};

export const readerContext: RegistryContext = {
  actorId: "reader-1",
  source: "fixture",
  permissions: ["registry.read"],
};

export const lifecycleContext: RegistryContext = {
  actorId: "admin-1",
  source: "fixture",
  permissions: ["registry.read", "registry.lifecycle"],
};

export function discoveryWith(
  registry: SkillRegistry,
  context: SkillDiscoveryContext,
  limits?: Parameters<typeof createSkillDiscovery>[0]["limits"],
): SkillDiscovery {
  return createSkillDiscovery({
    registry,
    context,
    ...(limits === undefined ? {} : { limits }),
  });
}

export async function expectDiscoveryCode(
  action: () => Promise<unknown>,
  code: SkillDiscoveryError["code"],
  label: string,
): Promise<SkillDiscoveryError> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof SkillDiscoveryError, `${label}: type`);
    assert.equal(error.code, code, `${label}: code`);
    return error;
  }
  throw new Error(`${label}: expected ${code}, call succeeded`);
}

export function findSummary(
  summaries: readonly RegistrySkillSummary[],
  skillId: string,
  version?: string,
): RegistrySkillSummary {
  const found = summaries.find(
    (summary) =>
      summary.skillId === skillId &&
      (version === undefined || summary.version === version),
  );
  assert.ok(found, `expected an authorized summary for ${skillId}`);
  return found;
}

export function refKey(ref: {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly contentHash: string;
}): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`;
}

export function itemKeys(page: SkillDiscoveryPage): string[] {
  return page.items.map((item) => refKey(item.ref));
}

export function refOf(definition: SkillDefinitionInput): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

export function baseDefinition(
  overrides: Partial<SkillDefinitionInput> = {},
): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: "fixture.game",
    skillId: "move",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: "Move to a nearby block.",
    inputContract: { id: "fixture.move.input", version: "1" },
    outputContract: { id: "fixture.move.output", version: "1" },
    execution: {
      type: "base",
      contract: { id: "fixture.move.exec", version: "1" },
    },
    dependencyRefs: [],
    lineage: null,
    ...overrides,
  } as SkillDefinitionInput;
}

export function derivedDefinition(
  overrides: Partial<SkillDefinitionInput> = {},
): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId: "harvest",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: "Harvest a mature crop near the base.",
    inputContract: { id: "fixture.harvest.input", version: "1" },
    outputContract: { id: "fixture.harvest.output", version: "1" },
    execution: {
      type: "derived",
      artifact: {
        id: "fixture.harvest.ir",
        version: "1",
        content: '{"sequence":[{"call":"move"}]}',
      },
    },
    dependencyRefs: [],
    lineage: {
      relation: "derived-from",
      sources: [
        {
          namespace: "fixture.game",
          skillId: "move",
          version: "1.0.0",
          contentHash: "sha256:" + "0".repeat(64),
        },
      ],
    },
    ...overrides,
  } as SkillDefinitionInput;
}

export interface DiscoveryFixture {
  readonly registry: SkillRegistry;
  readonly refs: {
    readonly base: SkillRef;
    readonly derived: SkillRef;
    readonly privateCandidate: SkillRef;
    readonly deprecatedBase: SkillRef;
    readonly revokedBase: SkillRef;
    readonly otherNamespaceBase: SkillRef;
    readonly travelHead: SkillRef;
    readonly travelSuperseded: SkillRef;
  };
}

export async function createDiscoveryFixture(): Promise<DiscoveryFixture> {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-17T00:00:00.000Z",
    lockedClosureValidator: {
      validate: () => ({ status: "valid" }),
    },
  });
  await registry.open();

  const base = baseDefinition();
  const baseRef = refOf(base);
  await registry.registerBase(
    {
      definition: base,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: {
        implementationId: "fixture.move.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.move",
      },
      mutationId: "m-base-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  await registry.recordValidation(
    {
      ref: baseRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-base-validation",
      expectedRevision: 1,
    },
    providerContext,
  );
  await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      mutationId: "m-base-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );

  const derived = derivedDefinition({
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const derivedRef = refOf(derived);
  await registry.createCandidate(
    {
      definition: derived,
      changeSummary: "initial derived harvest",
      mutationId: "m-derived-candidate",
      expectedRevision: 0,
    },
    agentContext,
  );
  await registry.recordValidation(
    {
      ref: derivedRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-derived-validation",
      expectedRevision: 1,
    },
    providerContext,
  );
  await registry.recordTrial(
    {
      ref: derivedRef,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
      },
      mutationId: "m-derived-trial",
      expectedRevision: 2,
    },
    agentContext,
  );
  await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: derivedRef.namespace,
        skillId: derivedRef.skillId,
        candidateRevision: 1,
      },
      mutationId: "m-derived-publish",
      expectedRevision: 3,
    },
    publisherContext,
  );

  const privateCandidate = derivedDefinition({
    namespace: "fixture.game",
    skillId: "build",
    version: "0.1.0",
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const privateCandidateRef = refOf(privateCandidate);
  await registry.createCandidate(
    {
      definition: privateCandidate,
      changeSummary: "private draft",
      mutationId: "m-private-candidate",
      expectedRevision: 0,
    },
    creatorContext,
  );

  const deprecatedBase = baseDefinition({ version: "2.0.0" });
  const deprecatedBaseRef = refOf(deprecatedBase);
  await registry.registerBase(
    {
      definition: deprecatedBase,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.move.exec", version: "2" },
      implementation: {
        implementationId: "fixture.move.impl",
        implementationVersion: "2",
        bindingKey: "binding:fixture.move.v2",
      },
      mutationId: "m-deprecated-register",
      expectedRevision: 3,
    },
    providerContext,
  );
  await registry.recordValidation(
    {
      ref: deprecatedBaseRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-deprecated-validation",
      expectedRevision: 4,
    },
    providerContext,
  );
  await registry.publish(
    {
      target: { type: "base", ref: deprecatedBaseRef },
      mutationId: "m-deprecated-publish",
      expectedRevision: 5,
    },
    publisherContext,
  );
  await registry.deprecate(
    {
      ref: deprecatedBaseRef,
      reason: "superseded by a future fixture",
      mutationId: "m-deprecated",
      expectedRevision: 6,
    },
    lifecycleContext,
  );

  const revokedBase = baseDefinition({
    skillId: "scan",
    description: "Scan the surrounding area.",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
  });
  const revokedBaseRef = refOf(revokedBase);
  await registry.registerBase(
    {
      definition: revokedBase,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.scan.exec", version: "1" },
      implementation: {
        implementationId: "fixture.scan.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.scan",
      },
      mutationId: "m-revoked-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  await registry.recordValidation(
    {
      ref: revokedBaseRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-revoked-validation",
      expectedRevision: 1,
    },
    providerContext,
  );
  await registry.publish(
    {
      target: { type: "base", ref: revokedBaseRef },
      mutationId: "m-revoked-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );
  await registry.revokeRegistration(
    {
      ref: revokedBaseRef,
      reason: "provider withdrew the implementation",
      mutationId: "m-revoked",
      expectedRevision: 3,
    },
    providerContext,
  );

  const otherNamespace = baseDefinition({
    namespace: "other.game",
    skillId: "farm",
    description: "Farm a plot in another game namespace.",
  });
  const otherNamespaceRef = refOf(otherNamespace);
  await registry.registerBase(
    {
      definition: otherNamespace,
      providerRegistrationRevision: "1",
      contract: { id: "other.farm.exec", version: "1" },
      implementation: {
        implementationId: "other.farm.impl",
        implementationVersion: "1",
        bindingKey: "binding:other.farm",
      },
      mutationId: "m-other-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  await registry.recordValidation(
    {
      ref: otherNamespaceRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-other-validation",
      expectedRevision: 1,
    },
    providerContext,
  );
  await registry.publish(
    {
      target: { type: "base", ref: otherNamespaceRef },
      mutationId: "m-other-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );

  const travelSuperseded = derivedDefinition({
    skillId: "travel",
    version: "1.0.0",
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const travelSupersededRef = refOf(travelSuperseded);
  await registry.createCandidate(
    {
      definition: travelSuperseded,
      changeSummary: "first travel draft",
      mutationId: "m-travel-create",
      expectedRevision: 0,
    },
    agentContext,
  );
  const travelHead = derivedDefinition({
    skillId: "travel",
    version: "2.0.0",
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  });
  const travelHeadRef = refOf(travelHead);
  await registry.reviseCandidate(
    {
      namespace: "fixture.game",
      skillId: "travel",
      candidateRevision: 1,
      definition: travelHead,
      changeSummary: "revised travel draft",
      mutationId: "m-travel-revise",
      expectedRevision: 1,
    },
    agentContext,
  );

  return {
    registry,
    refs: {
      base: baseRef,
      derived: derivedRef,
      privateCandidate: privateCandidateRef,
      deprecatedBase: deprecatedBaseRef,
      revokedBase: revokedBaseRef,
      otherNamespaceBase: otherNamespaceRef,
      travelHead: travelHeadRef,
      travelSuperseded: travelSupersededRef,
    },
  };
}

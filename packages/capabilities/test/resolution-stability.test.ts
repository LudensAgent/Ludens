import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { SkillDefinitionInput, SkillRegistry } from "@ludensagent/capabilities/registry";
import {
  createSkillResolver,
  type ContractResolver,
  type ResolveFailure,
  type SkillResolutionErrorCode,
  type SkillResolver,
  type TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";

import {
  agentContext,
  assertResolved,
  baseDefinition,
  createClosureFixture,
  derivedDefinition,
  expectFailure,
  lifecycleContext,
  providerContext,
  publisherContext,
  refOf,
  trustedBudget,
  trustedEnv,
} from "./closure-helpers.ts";

interface StabilityFixture {
  readonly registry: SkillRegistry;
  readonly resolver: SkillResolver;
  readonly contractResolver: ContractResolver;
  readonly baseRef: SkillRef;
  readonly rootRef: SkillRef;
}

async function createStabilityFixture(): Promise<StabilityFixture> {
  const fixture = await createClosureFixture({ lockedClosure: true });
  return {
    registry: fixture.registry,
    resolver: createSkillResolver({
      registry: fixture.registry,
      context: agentContext,
      contractResolver: fixture.contractResolver,
    }),
    contractResolver: fixture.contractResolver,
    baseRef: fixture.refs.base,
    rootRef: fixture.refs.root,
  };
}

async function currentRevision(
  registry: SkillRegistry,
  ref: SkillRef,
): Promise<number> {
  return (await registry.getExact(ref, agentContext)).aggregateRevision;
}

async function addReleaseEvidence(
  registry: SkillRegistry,
  ref: SkillRef,
  mutationPrefix: string,
): Promise<void> {
  await registry.recordValidation(
    {
      ref,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: `${mutationPrefix}-validation`,
      expectedRevision: await currentRevision(registry, ref),
    },
    providerContext,
  );
  await registry.recordTrial(
    {
      ref,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
      },
      mutationId: `${mutationPrefix}-trial`,
      expectedRevision: await currentRevision(registry, ref),
    },
    agentContext,
  );
}

async function publishCandidate(
  registry: SkillRegistry,
  ref: SkillRef,
  candidateRevision: number,
  mutationId: string,
): Promise<void> {
  await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: ref.namespace,
        skillId: ref.skillId,
        candidateRevision,
      },
      mutationId,
      expectedRevision: await currentRevision(registry, ref),
    },
    publisherContext,
  );
}

test("publishing a new version and moving the pointer leave an existing description fixed", async (t) => {
  const fixture = await createStabilityFixture();
  t.after(() => fixture.registry.close());
  const { registry, resolver, baseRef } = fixture;

  const v1 = derivedDefinition("pkg", baseRef);
  const v1Ref = refOf(v1);
  await registry.createCandidate(
    {
      definition: v1,
      changeSummary: "pkg v1",
      mutationId: "m-pkg-v1",
      expectedRevision: 0,
    },
    agentContext,
  );
  await addReleaseEvidence(registry, v1Ref, "m-pkg-v1");
  await publishCandidate(registry, v1Ref, 1, "m-publish-v1");
  const first = await resolver.resolve(v1Ref, { target: "oak" }, trustedEnv());
  assertResolved(first, "v1");
  const firstSnapshot = JSON.stringify(first.description);
  const defaultBefore = (await registry.getExact(v1Ref, agentContext))
    .defaultReleaseId;
  assert.notEqual(defaultBefore, null);

  const v2 = {
    ...derivedDefinition("pkg", baseRef),
    version: "2.0.0",
    description: "Derived pkg v2.",
  } satisfies SkillDefinitionInput;
  const v2Ref = refOf(v2);
  assert.notEqual(v2Ref.contentHash, v1Ref.contentHash);
  await registry.reviseCandidate(
    {
      namespace: "fixture.game",
      skillId: "pkg",
      candidateRevision: 1,
      definition: v2,
      changeSummary: "pkg v2",
      mutationId: "m-revise-v2",
      expectedRevision: await currentRevision(registry, v1Ref),
    },
    agentContext,
  );
  await addReleaseEvidence(registry, v2Ref, "m-pkg-v2");
  await publishCandidate(registry, v2Ref, 2, "m-publish-v2");

  const afterRegistry = await registry.getExact(v1Ref, agentContext);
  const v2View = await registry.getExact(v2Ref, agentContext);
  assert.equal(
    afterRegistry.defaultReleaseId,
    v2View.releases[0]?.releaseId,
    "the pointer now targets the v2 release",
  );
  assert.equal(v2View.defaultReleaseId, afterRegistry.defaultReleaseId);
  assert.equal(afterRegistry.releases[0]?.status, "active");

  const firstAgain = await resolver.resolve(
    v1Ref,
    { target: "oak" },
    trustedEnv(),
  );
  assertResolved(firstAgain, "v1 after supersede");
  assert.equal(
    JSON.stringify(firstAgain.description),
    firstSnapshot,
    "the existing v1 description does not drift",
  );

  const second = await resolver.resolve(v2Ref, { target: "oak" }, trustedEnv());
  assertResolved(second, "v2");
  assert.equal(second.description.nodes.length, 2);
  const pkgNode = second.description.nodes.find(
    (node) => node.ref.skillId === "pkg",
  );
  assert.equal(pkgNode?.ref.version, "2.0.0");
  assert.notEqual(second.description.fingerprint, first.description.fingerprint);

  const superseded = await registry.getCandidate(
    "fixture.game",
    "pkg",
    1,
    agentContext,
  );
  assert.equal(superseded.status, "superseded");
  const head = await registry.getCandidate(
    "fixture.game",
    "pkg",
    2,
    agentContext,
  );
  assert.equal(head.status, "open");
});

test("disabling or revoking a base dependency blocks new resolves but not the old description", async (t) => {
  const fixture = await createStabilityFixture();
  t.after(() => fixture.registry.close());
  const { registry, resolver, baseRef, rootRef } = fixture;

  const before = await resolver.resolve(rootRef, { target: "oak" }, trustedEnv());
  assertResolved(before, "root before revocation");

  await registry.disable(
    {
      ref: baseRef,
      reason: "maintenance",
      mutationId: "m-disable-base",
      expectedRevision: await currentRevision(registry, baseRef),
    },
    lifecycleContext,
  );
  expectFailure(
    await resolver.resolve(rootRef, { target: "oak" }, trustedEnv()),
    "unknown",
    "binding_unknown",
    "disabled dependency",
  );
  assert.equal(
    (await registry.getExact(baseRef, agentContext)).baseRegistration?.status,
    "disabled",
  );

  await registry.revokeRegistration(
    {
      ref: baseRef,
      reason: "provider retired",
      mutationId: "m-revoke-base",
      expectedRevision: await currentRevision(registry, baseRef),
    },
    lifecycleContext,
  );
  expectFailure(
    await resolver.resolve(rootRef, { target: "oak" }, trustedEnv()),
    "unknown",
    "binding_unknown",
    "revoked dependency",
  );
  assert.equal(
    (await registry.getExact(baseRef, agentContext)).baseRegistration?.status,
    "revoked",
  );

  // The old handoff keeps the facts it was built with; L4 re-verifies them
  // against the current Registry before admission.
  assert.equal(Object.isFrozen(before.description), true);
  const baseNode = before.description.nodes.find(
    (node) => node.kind === "base",
  );
  assert.equal(baseNode?.kind, "base");
  if (baseNode?.kind === "base") {
    assert.equal(baseNode.base.bindingAvailability, "available");
    assert.equal(baseNode.base.implementation.implementationVersion, "1");
  }
});

test("release deprecation and disablement govern pointers while exact artifacts stay pinned", async (t) => {
  const fixture = await createStabilityFixture();
  t.after(() => fixture.registry.close());
  const { registry, resolver, rootRef } = fixture;

  await addReleaseEvidence(registry, rootRef, "m-root-release");
  await publishCandidate(registry, rootRef, 1, "m-publish-root");
  const first = await resolver.resolve(rootRef, { target: "oak" }, trustedEnv());
  assertResolved(first, "published root");
  const snapshot = JSON.stringify(first.description);

  await registry.deprecate(
    {
      ref: rootRef,
      reason: "superseded",
      mutationId: "m-deprecate-root",
      expectedRevision: await currentRevision(registry, rootRef),
    },
    lifecycleContext,
  );
  const deprecatedView = await registry.getExact(rootRef, agentContext);
  assert.equal(deprecatedView.releases[0]?.status, "deprecated");
  assert.equal(deprecatedView.defaultReleaseId, null);

  // Exact content-hash refs remain resolvable; release lifecycle changes
  // discovery/pointers, while base registration revocation blocks resolution.
  const afterDeprecate = await resolver.resolve(
    rootRef,
    { target: "oak" },
    trustedEnv(),
  );
  assertResolved(afterDeprecate, "deprecated root");
  assert.equal(JSON.stringify(afterDeprecate.description), snapshot);

  await registry.disable(
    {
      ref: rootRef,
      reason: "withdrawn",
      mutationId: "m-disable-root",
      expectedRevision: await currentRevision(registry, rootRef),
    },
    lifecycleContext,
  );
  assert.equal(
    (await registry.getExact(rootRef, agentContext)).releases[0]?.status,
    "disabled",
  );
  const afterDisable = await resolver.resolve(
    rootRef,
    { target: "oak" },
    trustedEnv(),
  );
  assertResolved(afterDisable, "disabled root");
  assert.equal(JSON.stringify(afterDisable.description), snapshot);
});

test("deprecated or disabled derived dependencies stay pinned by exact content", async (t) => {
  const fixture = await createStabilityFixture();
  t.after(() => fixture.registry.close());
  const { registry, resolver, baseRef } = fixture;

  const pkg = derivedDefinition("pkg", baseRef);
  const pkgRef = refOf(pkg);
  await registry.createCandidate(
    {
      definition: pkg,
      changeSummary: "pkg candidate",
      mutationId: "m-pkg",
      expectedRevision: 0,
    },
    agentContext,
  );
  await addReleaseEvidence(registry, pkgRef, "m-pkg");
  await publishCandidate(registry, pkgRef, 1, "m-publish-pkg");

  const dependent = derivedDefinition("dependent", pkgRef);
  const dependentRef = refOf(dependent);
  await registry.createCandidate(
    {
      definition: dependent,
      changeSummary: "dependent candidate",
      mutationId: "m-dependent",
      expectedRevision: 0,
    },
    agentContext,
  );

  const first = await resolver.resolve(
    dependentRef,
    { target: "oak" },
    trustedEnv(),
  );
  assertResolved(first, "dependent root");
  const fingerprint = first.description.fingerprint;

  await registry.deprecate(
    {
      ref: pkgRef,
      reason: "superseded",
      mutationId: "m-deprecate-pkg",
      expectedRevision: await currentRevision(registry, pkgRef),
    },
    lifecycleContext,
  );
  assert.equal(
    (await registry.getExact(pkgRef, agentContext)).releases[0]?.status,
    "deprecated",
  );
  const afterDeprecate = await resolver.resolve(
    dependentRef,
    { target: "oak" },
    trustedEnv(),
  );
  assertResolved(afterDeprecate, "dependent after deprecate");
  assert.equal(afterDeprecate.description.fingerprint, fingerprint);

  await registry.disable(
    {
      ref: pkgRef,
      reason: "withdrawn",
      mutationId: "m-disable-pkg",
      expectedRevision: await currentRevision(registry, pkgRef),
    },
    lifecycleContext,
  );
  assert.equal(
    (await registry.getExact(pkgRef, agentContext)).releases[0]?.status,
    "disabled",
  );
  const afterDisable = await resolver.resolve(
    dependentRef,
    { target: "oak" },
    trustedEnv(),
  );
  assertResolved(afterDisable, "dependent after disable");
  assert.equal(afterDisable.description.fingerprint, fingerprint);
});

test("provider implementation changes need a new resolve and never hot-swap old descriptions", async (t) => {
  const fixture = await createStabilityFixture();
  t.after(() => fixture.registry.close());
  const { registry, resolver, baseRef, rootRef } = fixture;

  const before = await resolver.resolve(rootRef, { target: "oak" }, trustedEnv());
  assertResolved(before, "root before provider upgrade");
  const snapshot = JSON.stringify(before.description);

  const base2 = {
    ...baseDefinition(),
    version: "1.0.1",
    description: "Base base with provider upgrade.",
  } satisfies SkillDefinitionInput;
  const base2Ref = refOf(base2);
  assert.notEqual(base2Ref.contentHash, baseRef.contentHash);
  await registry.registerBase(
    {
      definition: base2,
      providerRegistrationRevision: "2",
      contract: { id: "fixture.base.exec", version: "1" },
      implementation: {
        implementationId: "fixture.base.impl",
        implementationVersion: "2",
        bindingKey: "binding:fixture.base",
      },
      mutationId: "m-base-v2",
      expectedRevision: await currentRevision(registry, baseRef),
    },
    providerContext,
  );

  const root2 = derivedDefinition("root2", base2Ref);
  const root2Ref = refOf(root2);
  await registry.createCandidate(
    {
      definition: root2,
      changeSummary: "root2 candidate",
      mutationId: "m-root2",
      expectedRevision: 0,
    },
    agentContext,
  );

  expectFailure(
    await resolver.resolve(root2Ref, { target: "oak" }, trustedEnv()),
    "unavailable",
    "binding_unknown",
    "stale provider binding",
  );

  const upgraded = await resolver.resolve(
    root2Ref,
    { target: "oak" },
    trustedEnv({
      bindings: [
        {
          bindingKey: "binding:fixture.base",
          implementationId: "fixture.base.impl",
          implementationVersion: "2",
          available: true,
        },
      ],
    }),
  );
  assertResolved(upgraded, "upgraded root");
  const upgradedBase = upgraded.description.nodes.find(
    (node) => node.kind === "base",
  );
  assert.equal(upgradedBase?.kind, "base");
  if (upgradedBase?.kind === "base") {
    assert.equal(upgradedBase.base.implementation.implementationVersion, "2");
  }

  const unchanged = await resolver.resolve(
    rootRef,
    { target: "oak" },
    trustedEnv(),
  );
  assertResolved(unchanged, "root after provider upgrade");
  assert.equal(JSON.stringify(unchanged.description), snapshot);
  const oldBase = unchanged.description.nodes.find(
    (node) => node.kind === "base",
  );
  assert.equal(oldBase?.kind, "base");
  if (oldBase?.kind === "base") {
    assert.equal(oldBase.base.implementation.implementationVersion, "1");
  }
});

test("environment, grant, budget, and permission changes require a new resolve", async (t) => {
  const fixture = await createStabilityFixture();
  t.after(() => fixture.registry.close());
  const { registry, resolver, contractResolver, rootRef } = fixture;
  const revisionBefore = await registry.getCatalogRevision(agentContext);

  const first = await resolver.resolve(rootRef, { target: "oak" }, trustedEnv());
  assertResolved(first, "root");
  assert.equal(first.description.environment.environmentRevision, "env-1");
  assert.equal(first.description.authorization.grantRef, "grant-1");
  const baseNode = first.description.nodes.find(
    (node) => node.kind === "base",
  );
  assert.equal(baseNode?.kind, "base");
  if (baseNode?.kind === "base") {
    assert.equal(baseNode.base.implementation.bindingKey, "binding:fixture.base");
  }

  const second = await resolver.resolve(
    rootRef,
    { target: "oak" },
    trustedEnv({ environmentRevision: "env-2" }),
  );
  assertResolved(second, "root under a new environment revision");
  assert.equal(
    second.description.closureFingerprint,
    first.description.closureFingerprint,
  );
  assert.notEqual(second.description.fingerprint, first.description.fingerprint);

  const envCases: Array<
    [
      string,
      TrustedResolveEnvironment,
      ResolveFailure["status"],
      SkillResolutionErrorCode,
    ]
  > = [
    [
      "game version change",
      trustedEnv({
        actualGameVersion: { scheme: "fixture-build", value: "r9" },
      }),
      "invalid",
      "version_incompatible",
    ],
    [
      "grant revocation",
      trustedEnv({
        authorization: { grantRef: "grant-1", allowedNamespaces: [] },
      }),
      "denied",
      "permission_denied",
    ],
    [
      "budget narrowing",
      trustedEnv({ budget: trustedBudget({ maxClosureNodes: 1 }) }),
      "denied",
      "budget_exceeded",
    ],
  ];
  for (const [label, env, status, code] of envCases) {
    expectFailure(
      await resolver.resolve(rootRef, { target: "oak" }, env),
      status,
      code,
      label,
    );
  }

  const restricted = createSkillResolver({
    registry,
    context: { actorId: "agent-1", source: "fixture", permissions: [] },
    contractResolver,
  });
  expectFailure(
    await restricted.resolve(rootRef, { target: "oak" }, trustedEnv()),
    "denied",
    "permission_denied",
    "Registry read permission revocation",
  );

  expectFailure(
    await resolver.resolve(
      { ...rootRef, contentHash: `sha256:${"f".repeat(64)}` },
      { target: "oak" },
      trustedEnv(),
    ),
    "not_found",
    "skill_not_found",
    "changed exact content hash",
  );

  const stable = await resolver.resolve(rootRef, { target: "oak" }, trustedEnv());
  assertResolved(stable, "root after failed attempts");
  assert.equal(stable.description.fingerprint, first.description.fingerprint);
  assert.equal(Object.isFrozen(first.description), true);
  assert.equal(
    await registry.getCatalogRevision(agentContext),
    revisionBefore,
    "resolution does not mutate the Registry",
  );
});

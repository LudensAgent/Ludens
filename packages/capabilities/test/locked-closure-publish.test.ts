import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createSkillLockedClosureValidator,
  type ContractResolver,
} from "@ludensagent/capabilities/resolution";
import {
  createSkillRegistry,
  RegistryError,
  type LockedClosureValidator,
  type SkillDefinitionInput,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";

import {
  agentContext,
  baseDefinition,
  contractMap,
  derivedDefinition,
  fakeDerivedView,
  fakeRef,
  lifecycleContext,
  providerContext,
  publisherContext,
  refOf,
  contractResolverFor,
} from "./closure-helpers.ts";

interface Setup {
  readonly registry: SkillRegistry;
  readonly baseRef: ReturnType<typeof refOf>;
  readonly contractResolver: ContractResolver;
  readonly validator: LockedClosureValidator;
}

async function setup(
  overrides: {
    readonly contractResolver?: ContractResolver;
    readonly validator?: LockedClosureValidator;
  } = {},
): Promise<Setup> {
  let registry: SkillRegistry;
  const contractResolver =
    overrides.contractResolver ?? contractResolverFor(contractMap());
  const validator =
    overrides.validator ??
    createSkillLockedClosureValidator({
      registry: () => registry,
      context: agentContext,
      contractResolver,
    });
  registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    lockedClosureValidator: validator,
  });
  await registry.open();
  const base = baseDefinition();
  const baseRef = refOf(base);
  await registry.registerBase(
    {
      definition: base,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.base.exec", version: "1" },
      implementation: {
        implementationId: "fixture.base.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.base",
      },
      mutationId: "m-base",
      expectedRevision: 0,
    },
    providerContext,
  );
  return { registry, baseRef, contractResolver, validator };
}

async function prepareDerived(
  registry: SkillRegistry,
  definition: SkillDefinitionInput,
  mutationPrefix: string,
): Promise<ReturnType<typeof refOf>> {
  const ref = refOf(definition);
  await registry.createCandidate(
    {
      definition,
      changeSummary: "candidate",
      mutationId: `${mutationPrefix}-candidate`,
      expectedRevision: 0,
    },
    agentContext,
  );
  await registry.recordValidation(
    {
      ref,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: `${mutationPrefix}-validation`,
      expectedRevision: 1,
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
      expectedRevision: 2,
    },
    agentContext,
  );
  return ref;
}

async function publishDerived(
  registry: SkillRegistry,
  ref: ReturnType<typeof refOf>,
): Promise<unknown> {
  return registry.publish(
    {
      target: {
        type: "candidate",
        namespace: ref.namespace,
        skillId: ref.skillId,
        candidateRevision: 1,
      },
      mutationId: "m-publish",
      expectedRevision: 3,
    },
    publisherContext,
  );
}

test("locked closure allows a valid real closure to publish", async (t) => {
  const { registry, baseRef } = await setup();
  t.after(() => registry.close());
  const ref = await prepareDerived(
    registry,
    derivedDefinition("publishable", baseRef),
    "m-valid",
  );
  const outcome = (await publishDerived(registry, ref)) as {
    mutationId: string;
    operation: string;
    ref: typeof ref;
    recordIds: readonly string[];
  };
  assert.equal(outcome.mutationId, "m-publish");
  assert.equal(outcome.operation, "publish");
  assert.deepEqual(outcome.ref, ref);
  assert.ok(outcome.recordIds.length > 0);
});

test("locked closure blocks dependency mismatch and unavailable validation", async (t) => {
  const { registry, baseRef } = await setup();
  t.after(() => registry.close());
  const source = baseDefinition("source");
  const sourceRef = refOf(source);
  await registry.registerBase(
    {
      definition: source,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.base.exec", version: "1" },
      implementation: {
        implementationId: "fixture.source.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.source",
      },
      mutationId: "m-source",
      expectedRevision: 0,
    },
    providerContext,
  );

  const mismatchBase = derivedDefinition("mismatch", sourceRef);
  const mismatch: SkillDefinitionInput = {
    ...mismatchBase,
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  };
  const mismatchRef = await prepareDerived(registry, mismatch, "m-mismatch");
  await assert.rejects(
    publishDerived(registry, mismatchRef),
    (error: unknown) =>
      error instanceof RegistryError &&
      error.code === "dependency_validation_failed",
  );
});

test("locked closure maps validator unavailability to the Registry gate", async (t) => {
  const { registry, baseRef } = await setup({
    contractResolver: {
      async resolve() {
        throw new Error("contract backend down");
      },
    },
  });
  t.after(() => registry.close());
  const ref = await prepareDerived(
    registry,
    derivedDefinition("unavailable", baseRef),
    "m-unavailable",
  );
  await assert.rejects(
    publishDerived(registry, ref),
    (error: unknown) =>
      error instanceof RegistryError &&
      error.code === "dependency_validation_unavailable",
  );
});

test("an undecidable closure is unavailable, not invalid", async (t) => {
  const { registry, baseRef } = await setup();
  t.after(() => registry.close());
  await registry.disable(
    {
      ref: baseRef,
      reason: "maintenance",
      mutationId: "m-disable-base",
      expectedRevision: 1,
    },
    lifecycleContext,
  );
  const ref = await prepareDerived(
    registry,
    derivedDefinition("undecidable", baseRef),
    "m-undecidable",
  );
  await assert.rejects(
    publishDerived(registry, ref),
    (error: unknown) =>
      error instanceof RegistryError &&
      error.code === "dependency_validation_unavailable",
  );
});

test("empty dependencies keep the L6.1 trivial-closure bypass", async (t) => {
  let called = false;
  const validator: LockedClosureValidator = {
    async validate() {
      called = true;
      return { status: "invalid", diagnostics: ["must not run"] };
    },
  };
  const { registry, baseRef } = await setup({ validator });
  t.after(() => registry.close());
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
  const outcome = await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      mutationId: "m-base-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );
  assert.equal(outcome.operation, "publish");
  assert.equal(called, false);
});

test("locked closure validator checks the provided exact set and requirement", async (t) => {
  const { registry, baseRef, validator } = await setup();
  t.after(() => registry.close());
  const definition = derivedDefinition("checked", baseRef);
  const ref = await prepareDerived(registry, definition, "m-checked");

  const valid = await validator.validate({
    root: ref,
    dependencies: [baseRef],
    gameVersionRequirement: definition.gameVersionRequirement,
  });
  assert.deepEqual(valid, { status: "valid" });

  const missing = await validator.validate({
    root: ref,
    dependencies: [],
    gameVersionRequirement: definition.gameVersionRequirement,
  });
  assert.equal(missing.status, "invalid");

  const extraRef = {
    namespace: "fixture.game",
    skillId: "extra",
    version: "1.0.0",
    contentHash: `sha256:${"a".repeat(64)}`,
  };
  const extra = await validator.validate({
    root: ref,
    dependencies: [baseRef, extraRef],
    gameVersionRequirement: definition.gameVersionRequirement,
  });
  assert.equal(extra.status, "invalid");

  const sameSizeDifferent = await validator.validate({
    root: ref,
    dependencies: [extraRef],
    gameVersionRequirement: definition.gameVersionRequirement,
  });
  assert.equal(sameSizeDifferent.status, "invalid");

  const wrongRequirement = await validator.validate({
    root: ref,
    dependencies: [baseRef],
    gameVersionRequirement: {
      type: "exact",
      scheme: "other-scheme",
      value: "r9",
    },
  });
  assert.equal(wrongRequirement.status, "invalid");

  const limited = createSkillLockedClosureValidator({
    registry: () => registry,
    context: agentContext,
    contractResolver: contractResolverFor(contractMap()),
    limits: { maxClosureNodes: 16 },
  });
  const limitedResult = await limited.validate({
    root: ref,
    dependencies: [baseRef],
    gameVersionRequirement: definition.gameVersionRequirement,
  });
  assert.deepEqual(limitedResult, { status: "valid" });
});

test("locked closure validator fails closed when its Registry is not ready", async () => {
  const resolver = contractResolverFor(contractMap());
  const notReady = createSkillLockedClosureValidator({
    registry: () => {
      throw new Error("registry not ready");
    },
    context: agentContext,
    contractResolver: resolver,
  });
  const result = await notReady.validate({
    root: {
      namespace: "fixture.game",
      skillId: "missing",
      version: "1.0.0",
      contentHash: `sha256:${"0".repeat(64)}`,
    },
    dependencies: [],
    gameVersionRequirement: { type: "exact", scheme: "x", value: "1" },
  });
  assert.equal(result.status, "unavailable");

  const noRegistry = createSkillLockedClosureValidator({
    registry: () => null as never,
    context: agentContext,
    contractResolver: resolver,
  });
  const noRegistryResult = await noRegistry.validate({
    root: {
      namespace: "fixture.game",
      skillId: "missing",
      version: "1.0.0",
      contentHash: `sha256:${"0".repeat(64)}`,
    },
    dependencies: [],
    gameVersionRequirement: { type: "exact", scheme: "x", value: "1" },
  });
  assert.equal(noRegistryResult.status, "unavailable");

  const stringFailure = createSkillLockedClosureValidator({
    registry: () => {
      throw "not ready";
    },
    context: agentContext,
    contractResolver: resolver,
  });
  const stringResult = await stringFailure.validate({
    root: {
      namespace: "fixture.game",
      skillId: "missing",
      version: "1.0.0",
      contentHash: `sha256:${"0".repeat(64)}`,
    },
    dependencies: [],
    gameVersionRequirement: { type: "exact", scheme: "x", value: "1" },
  });
  assert.equal(stringResult.status, "unavailable");
  if (stringResult.status === "unavailable") {
    assert.match(stringResult.reason, /not ready/);
  }

  for (const badRegistry of [
    () => ({}) as never,
    () => 1 as never,
  ]) {
    const invalidRegistry = createSkillLockedClosureValidator({
      registry: badRegistry,
      context: agentContext,
      contractResolver: resolver,
    });
    const result = await invalidRegistry.validate({
      root: {
        namespace: "fixture.game",
        skillId: "missing",
        version: "1.0.0",
        contentHash: `sha256:${"0".repeat(64)}`,
      },
      dependencies: [],
      gameVersionRequirement: { type: "exact", scheme: "x", value: "1" },
    });
    assert.equal(result.status, "unavailable");
  }

  const longFailure = createSkillLockedClosureValidator({
    registry: () => {
      throw "x".repeat(500);
    },
    context: agentContext,
    contractResolver: resolver,
  });
  const longResult = await longFailure.validate({
    root: {
      namespace: "fixture.game",
      skillId: "missing",
      version: "1.0.0",
      contentHash: `sha256:${"0".repeat(64)}`,
    },
    dependencies: [],
    gameVersionRequirement: { type: "exact", scheme: "x", value: "1" },
  });
  assert.equal(longResult.status, "unavailable");
  if (longResult.status === "unavailable") {
    assert.equal(longResult.reason.length, 400);
  }
});

test("locked closure bounds long cycle diagnostics", async () => {
  const root = fakeRef("x".repeat(180), "1");
  const view = fakeDerivedView(root, root);
  const fakeRegistry = {
    async getExact() {
      return view;
    },
  } as unknown as SkillRegistry;
  const validator = createSkillLockedClosureValidator({
    registry: () => fakeRegistry,
    context: agentContext,
    contractResolver: contractResolverFor(contractMap()),
  });
  const result = await validator.validate({
    root,
    dependencies: [root],
    gameVersionRequirement: view.definition.gameVersionRequirement,
  });
  assert.equal(result.status, "invalid");
  if (result.status === "invalid") {
    assert.equal(result.diagnostics[0]?.length, 400);
  }
});

test("locked closure validator options are validated", () => {
  const resolver = contractResolverFor(contractMap());
  const cases: Array<[string, () => unknown, string]> = [
    [
      "null options",
      () => createSkillLockedClosureValidator(null as never),
      "options",
    ],
    [
      "bad registry",
      () =>
        createSkillLockedClosureValidator({
          registry: 1 as never,
          context: agentContext,
          contractResolver: resolver,
        }),
      "options.registry",
    ],
    [
      "bad context",
      () =>
        createSkillLockedClosureValidator({
          registry: () => null as never,
          context: null as never,
          contractResolver: resolver,
        }),
      "options.context",
    ],
    [
      "bad resolver",
      () =>
        createSkillLockedClosureValidator({
          registry: () => null as never,
          context: agentContext,
          contractResolver: {} as never,
        }),
      "options.contractResolver",
    ],
    [
      "null resolver",
      () =>
        createSkillLockedClosureValidator({
          registry: () => null as never,
          context: agentContext,
          contractResolver: null as never,
        }),
      "options.contractResolver",
    ],
  ];
  for (const [label, action, path] of cases) {
    assert.throws(
      () => action(),
      (error: unknown) =>
        error instanceof SkillValidationFailure && error.path === path,
      label,
    );
  }
});

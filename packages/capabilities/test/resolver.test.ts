import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createSkillResolver,
  type ResolveFailure,
  type SkillResolutionErrorCode,
  type SkillResolver,
  type TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";

import {
  agentContext,
  baseDefinition,
  contractRef,
  createClosureFixture,
  derivedDefinition,
  expectFailure,
  lifecycleContext,
  loopDefinition,
  providerContext,
  refOf,
  trustedBudget,
  trustedEnv,
  type ClosureFixture,
} from "./closure-helpers.ts";
import type { SkillDefinitionInput } from "@ludensagent/capabilities/registry";

function resolverFor(fixture: ClosureFixture): SkillResolver {
  return createSkillResolver({
    registry: fixture.registry,
    context: agentContext,
    contractResolver: fixture.contractResolver,
  });
}

test("resolver binds a valid closure, inputs, environment, grant, and budget", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const before = await fixture.registry.getCatalogRevision(agentContext);
  const inputs = { target: "oak" };
  const result = await resolver.resolve(fixture.refs.root, inputs, trustedEnv());
  assert.equal(result.status, "resolved");
  if (result.status !== "resolved") {
    assert.fail("valid resolution failed");
  }
  assert.equal(result.inputSignature, "root(target: string)");
  const description = result.description;
  assert.equal(description.format, "ludens.fixed-execution");
  assert.equal(description.schemaVersion, 1);
  assert.deepEqual(description.root, fixture.refs.root);
  assert.equal(description.nodes.length, 3);
  assert.equal(description.edges.length, 2);
  assert.deepEqual(
    description.order.map((ref) => ref.skillId),
    ["base", "dep", "root"],
  );
  assert.deepEqual(
    { ...(description.inputs as Record<string, unknown>) },
    { target: "oak" },
  );
  assert.equal(Object.isFrozen(description.inputs), true);
  assert.deepEqual(description.environment, {
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
    environmentRevision: "env-1",
    allowedNamespaces: ["fixture.game"],
  });
  assert.deepEqual(description.authorization, {
    grantRef: "grant-1",
    requiredNamespaces: ["fixture.game"],
    allowedNamespaces: ["fixture.game"],
  });
  assert.deepEqual(description.budget.request, {
    closureNodes: 3,
    maxDepth: 1,
    maxCalls: 2,
    maxLoopIterations: 0,
    runtimeEnforcementRequired: true,
  });
  assert.deepEqual(description.budget.granted, trustedBudget());
  assert.deepEqual(description.validator, {
    validatorId: "ludens.skill-validator",
    validatorVersion: "1",
  });
  assert.match(description.closureFingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.match(description.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(description), true);
  assert.equal(Object.isFrozen(description.nodes), true);
  assert.equal(Object.isFrozen(description.nodes[0]), true);
  assert.equal(Object.isFrozen(description.environment), true);

  const baseNode = description.nodes.find((node) => node.kind === "base");
  assert.equal(baseNode?.kind, "base");
  if (baseNode?.kind === "base") {
    assert.equal(baseNode.base.bindingAvailability, "available");
    assert.equal(baseNode.base.implementation.bindingKey, "binding:fixture.base");
  }
  const derivedNode = description.nodes.find((node) => node.kind === "derived");
  if (derivedNode?.kind === "derived") {
    assert.equal(derivedNode.derived.kind, undefined);
    assert.equal(derivedNode.derived.ir.format, "ludens.skill-ir");
    assert.equal(derivedNode.derived.irSchemaVersion, 1);
    assert.equal(Object.isFrozen(derivedNode.derived.ir), true);
  }

  assert.equal("executionId" in description, false);
  assert.equal("programCounter" in description, false);
  assert.equal("cancelState" in description, false);

  const second = await resolver.resolve(fixture.refs.root, { target: "oak" }, trustedEnv());
  assert.equal(second.status, "resolved");
  if (second.status === "resolved") {
    assert.equal(second.description.fingerprint, description.fingerprint);
  }

  const otherRevision = await resolver.resolve(
    fixture.refs.root,
    { target: "oak" },
    trustedEnv({ environmentRevision: "env-2" }),
  );
  assert.equal(otherRevision.status, "resolved");
  if (otherRevision.status === "resolved") {
    assert.notEqual(otherRevision.description.fingerprint, description.fingerprint);
  }

  inputs.target = "changed";
  assert.deepEqual(
    { ...(description.inputs as Record<string, unknown>) },
    { target: "oak" },
  );

  assert.equal(
    await fixture.registry.getCatalogRevision(agentContext),
    before,
    "resolution does not mutate the Registry",
  );
});

test("resolver computes loop and call budget requests", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const definition = loopDefinition("loop", fixture.refs.base);
  const ref = refOf(definition);
  await fixture.registry.createCandidate(
    {
      definition,
      changeSummary: "loop candidate",
      mutationId: "m-loop",
      expectedRevision: 0,
    },
    agentContext,
  );
  const result = await resolver.resolve(
    ref,
    { target: "oak", items: ["a", "b"], flag: true },
    trustedEnv(),
  );
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.deepEqual(result.description.budget.request, {
      closureNodes: 2,
      maxDepth: 2,
      maxCalls: 6,
      maxLoopIterations: 5,
      runtimeEnforcementRequired: true,
    });
  }

  await expectFailure(
    await resolver.resolve(
      ref,
      { target: "oak", items: ["a"], flag: true },
      trustedEnv({ budget: trustedBudget({ maxDepth: 1 }) }),
    ),
    "denied",
    "budget_exceeded",
    "loop depth budget",
  );

  await expectFailure(
    await resolver.resolve(
      ref,
      { target: "oak", items: ["a", "b"], flag: true },
      trustedEnv({ budget: trustedBudget({ maxLoopIterations: 4 }) }),
    ),
    "denied",
    "budget_exceeded",
    "loop iteration budget",
  );
});

test("resolver resolves a base root without runtime enforcement", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const result = await resolverFor(fixture).resolve(
    fixture.refs.base,
    { target: "oak" },
    trustedEnv(),
  );
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.description.nodes.length, 1);
    assert.equal(result.description.nodes[0]?.kind, "base");
    assert.deepEqual(result.description.budget.request, {
      closureNodes: 1,
      maxDepth: 0,
      maxCalls: 0,
      maxLoopIterations: 0,
      runtimeEnforcementRequired: false,
    });
  }
});

test("resolver rejects invalid inputs and bounds them", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const sparse: string[] = ["a"];
  sparse[2] = "c";

  const cases: Array<[string, unknown]> = [
    ["missing input", {}],
    ["wrong type", { target: 1 }],
    ["extra field", { target: "x", extra: 1 }],
    ["circular input", circular],
    ["function input", { target: () => "x" }],
    ["null value", { target: null }],
    ["non-finite number", { target: Number.POSITIVE_INFINITY }],
    ["negative zero", { target: -0 }],
    ["non-plain object", { target: new Date() }],
    ["throwing getter", Object.defineProperty({}, "target", {
      enumerable: true,
      get() {
        throw new Error("input boom");
      },
    })],
  ];
  for (const [label, inputs] of cases) {
    const failed = await resolver.resolve(fixture.refs.root, inputs, trustedEnv());
    await expectFailure(
      failed,
      "invalid",
      "contract_mismatch",
      label,
    );
    if (failed.status !== "resolved") {
      assert.equal(failed.inputSignature, "root(target: string)", label);
    }
  }

  const sparseResult = await resolver.resolve(
    fixture.refs.root,
    { target: sparse },
    trustedEnv(),
  );
  expectFailure(sparseResult, "invalid", "contract_mismatch", "sparse array");
  if (sparseResult.status !== "resolved") {
    assert.match(sparseResult.diagnostics[0]!.message, /sparse/);
  }

  const boundCases: Array<[string, unknown, SkillResolutionErrorCode]> = [
    [
      "too deep",
      (() => {
        let value: unknown = "x";
        for (let index = 0; index < 17; index += 1) {
          value = { nested: value };
        }
        return { target: value };
      })(),
      "resolver_limit_exceeded",
    ],
    [
      "too many values",
      { target: Array.from({ length: 257 }, () => "x") },
      "resolver_limit_exceeded",
    ],
  ];
  for (const [label, inputs, code] of boundCases) {
    const failedBound = await resolver.resolve(
      fixture.refs.root,
      inputs,
      trustedEnv(),
    );
    await expectFailure(failedBound, "invalid", code, label);
    if (failedBound.status !== "resolved") {
      assert.equal(failedBound.inputSignature, undefined, label);
    }
  }

  const bounded = createSkillResolver({
    registry: fixture.registry,
    context: agentContext,
    contractResolver: fixture.contractResolver,
    limits: { maxInputBytes: 5 },
  });
  await expectFailure(
    await bounded.resolve(
      fixture.refs.root,
      { target: "a-long-value" },
      trustedEnv(),
    ),
    "invalid",
    "resolver_limit_exceeded",
    "input byte limit",
  );

  const restricted = createSkillResolver({
    registry: fixture.registry,
    context: { actorId: "agent-1", source: "fixture", permissions: [] },
    contractResolver: fixture.contractResolver,
  });
  await expectFailure(
    await restricted.resolve(fixture.refs.root, { target: "oak" }, trustedEnv()),
    "denied",
    "permission_denied",
    "restricted Registry context",
  );
});

test("resolver enforces version, namespace, grant, and binding facts", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const root = fixture.refs.root;
  const inputs = { target: "oak" };
  const binding = {
    bindingKey: "binding:fixture.base",
    implementationId: "fixture.base.impl",
    implementationVersion: "1",
    available: true,
  };

  const cases: Array<
    [
      string,
      TrustedResolveEnvironment,
      ResolveFailure["status"],
      SkillResolutionErrorCode,
    ]
  > = [
    [
      "incompatible version",
      trustedEnv({
        actualGameVersion: { scheme: "fixture-build", value: "r9" },
      }),
      "invalid",
      "version_incompatible",
    ],
    [
      "missing actual version",
      trustedEnv({ actualGameVersion: undefined }),
      "unknown",
      "version_unknown",
    ],
    [
      "scheme mismatch",
      trustedEnv({
        actualGameVersion: { scheme: "other-scheme", value: "r1" },
      }),
      "unknown",
      "version_unknown",
    ],
    [
      "environment namespace scope",
      trustedEnv({ allowedNamespaces: ["other.game"] }),
      "denied",
      "namespace_denied",
    ],
    [
      "invocation grant namespace",
      trustedEnv({
        authorization: {
          grantRef: "grant-1",
          allowedNamespaces: ["other.game"],
        },
      }),
      "denied",
      "permission_denied",
    ],
    ["missing binding", trustedEnv({ bindings: [] }), "unknown", "binding_unknown"],
    [
      "unavailable binding",
      trustedEnv({ bindings: [{ ...binding, available: false }] }),
      "unavailable",
      "binding_unknown",
    ],
    [
      "binding identity mismatch",
      trustedEnv({
        bindings: [
          { ...binding, implementationId: "other.impl", implementationVersion: "9" },
        ],
      }),
      "unavailable",
      "binding_unknown",
    ],
  ];
  for (const [label, env, status, code] of cases) {
    expectFailure(
      await resolver.resolve(root, inputs, env),
      status,
      code,
      label,
    );
  }
});

test("resolver applies namespace and version facts to every dependency node", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const foreignBase: SkillDefinitionInput = {
    kind: "base",
    namespace: "other.game",
    skillId: "foreign",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r2",
    },
    description: "Foreign base.",
    inputContract: contractRef("fixture.base.input"),
    outputContract: contractRef("fixture.base.output"),
    execution: {
      type: "base",
      contract: contractRef("fixture.base.exec"),
    },
    dependencyRefs: [],
    lineage: null,
  };
  const foreignRef = refOf(foreignBase);
  await fixture.registry.registerBase(
    {
      definition: foreignBase,
      providerRegistrationRevision: "1",
      contract: contractRef("fixture.base.exec"),
      implementation: {
        implementationId: "fixture.foreign.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.foreign",
      },
      mutationId: "m-foreign",
      expectedRevision: 0,
    },
    providerContext,
  );
  const rootDefinition = derivedDefinition("foreign-root", foreignRef);
  const root = refOf(rootDefinition);
  await fixture.registry.createCandidate(
    {
      definition: rootDefinition,
      changeSummary: "foreign root candidate",
      mutationId: "m-foreign-root",
      expectedRevision: 0,
    },
    agentContext,
  );

  const resolver = resolverFor(fixture);
  const inputs = { target: "oak" };
  await expectFailure(
    await resolver.resolve(
      root,
      inputs,
      trustedEnv({
        bindings: [
          {
            bindingKey: "binding:fixture.foreign",
            implementationId: "fixture.foreign.impl",
            implementationVersion: "1",
            available: true,
          },
        ],
      }),
    ),
    "denied",
    "namespace_denied",
    "dependency outside the environment namespace scope",
  );
  await expectFailure(
    await resolver.resolve(
      root,
      inputs,
      trustedEnv({
        allowedNamespaces: ["fixture.game", "other.game"],
        authorization: {
          grantRef: "grant-1",
          allowedNamespaces: ["fixture.game", "other.game"],
        },
        bindings: [
          {
            bindingKey: "binding:fixture.foreign",
            implementationId: "fixture.foreign.impl",
            implementationVersion: "1",
            available: true,
          },
        ],
      }),
    ),
    "invalid",
    "version_incompatible",
    "dependency version incompatible with the actual game",
  );
});

test("resolver reports a missing dependency as invalid, not a missing root", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const missingRef: SkillRef = {
    namespace: "fixture.game",
    skillId: "missing",
    version: "1.0.0",
    contentHash: `sha256:${"e".repeat(64)}`,
  };
  const definition = {
    ...baseDefinition("base-root"),
    dependencyRefs: [missingRef],
  } satisfies SkillDefinitionInput;
  const root = refOf(definition);
  await fixture.registry.registerBase(
    {
      definition,
      providerRegistrationRevision: "1",
      contract: contractRef("fixture.base.exec"),
      implementation: {
        implementationId: "fixture.base.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.base",
      },
      mutationId: "m-base-root",
      expectedRevision: 0,
    },
    providerContext,
  );
  expectFailure(
    await resolverFor(fixture).resolve(root, { target: "oak" }, trustedEnv()),
    "invalid",
    "skill_not_found",
    "missing dependency",
  );
});

test("resolver keeps environment and grant namespace scopes distinct", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const foreignBase: SkillDefinitionInput = {
    kind: "base",
    namespace: "other.game",
    skillId: "foreign",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: "Foreign base.",
    inputContract: contractRef("fixture.base.input"),
    outputContract: contractRef("fixture.base.output"),
    execution: {
      type: "base",
      contract: contractRef("fixture.base.exec"),
    },
    dependencyRefs: [],
    lineage: null,
  };
  const foreignRef = refOf(foreignBase);
  await fixture.registry.registerBase(
    {
      definition: foreignBase,
      providerRegistrationRevision: "1",
      contract: contractRef("fixture.base.exec"),
      implementation: {
        implementationId: "fixture.foreign.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.foreign",
      },
      mutationId: "m-foreign-ok",
      expectedRevision: 0,
    },
    providerContext,
  );
  const rootDefinition = derivedDefinition("shared-root", foreignRef);
  const root = refOf(rootDefinition);
  await fixture.registry.createCandidate(
    {
      definition: rootDefinition,
      changeSummary: "shared root candidate",
      mutationId: "m-shared-root",
      expectedRevision: 0,
    },
    agentContext,
  );

  const result = await resolverFor(fixture).resolve(
    root,
    { target: "oak" },
    trustedEnv({
      allowedNamespaces: ["extra.game", "other.game", "fixture.game"],
      authorization: {
        grantRef: "grant-1",
        allowedNamespaces: ["fixture.game", "other.game"],
      },
      bindings: [
        {
          bindingKey: "binding:fixture.foreign",
          implementationId: "fixture.foreign.impl",
          implementationVersion: "1",
          available: true,
        },
      ],
    }),
  );
  assert.equal(result.status, "resolved");
  if (result.status !== "resolved") {
    assert.fail("multi-namespace resolution failed");
  }
  assert.deepEqual(result.description.authorization.requiredNamespaces, [
    "fixture.game",
    "other.game",
  ]);
  assert.deepEqual(result.description.authorization.allowedNamespaces, [
    "fixture.game",
    "other.game",
  ]);
  assert.deepEqual(result.description.environment.allowedNamespaces, [
    "extra.game",
    "fixture.game",
    "other.game",
  ]);
});

test("resolver reports missing roots and invalid references precisely", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const wrongRef: SkillRef = {
    ...fixture.refs.root,
    contentHash: `sha256:${"f".repeat(64)}`,
  };
  await expectFailure(
    await resolver.resolve(wrongRef, { target: "oak" }, trustedEnv()),
    "not_found",
    "skill_not_found",
    "missing root",
  );
  await expectFailure(
    await resolver.resolve(
      { ...fixture.refs.root, version: "latest" } as SkillRef,
      { target: "oak" },
      trustedEnv(),
    ),
    "invalid",
    "invalid_skill_ref",
    "latest root",
  );
});

test("resolver reports undecidable base registrations as unknown", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  await fixture.registry.disable(
    {
      ref: fixture.refs.base,
      reason: "maintenance",
      mutationId: "m-disable-base",
      expectedRevision: 1,
    },
    lifecycleContext,
  );
  await expectFailure(
    await resolver.resolve(fixture.refs.root, { target: "oak" }, trustedEnv()),
    "unknown",
    "binding_unknown",
    "inactive base registration",
  );
});

test("resolver validates trusted environment and options", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const root = fixture.refs.root;

  const envCases: Array<[string, unknown]> = [
    ["null environment", null],
    ["unknown environment key", { ...trustedEnv(), extra: true }],
    [
      "missing bindings",
      (() => {
        const { bindings: _bindings, ...rest } = trustedEnv();
        return rest;
      })(),
    ],
    [
      "zero budget",
      trustedEnv({ budget: trustedBudget({ maxClosureNodes: 0 }) }),
    ],
    [
      "bad actual version",
      trustedEnv({
        actualGameVersion: { scheme: "", value: "r1" },
      }),
    ],
    [
      "non-array namespaces",
      { ...trustedEnv(), allowedNamespaces: "fixture.game" },
    ],
    [
      "empty namespace",
      { ...trustedEnv(), allowedNamespaces: [""] },
    ],
    [
      "duplicate binding",
      {
        ...trustedEnv(),
        bindings: [
          {
            bindingKey: "binding:fixture.base",
            implementationId: "fixture.base.impl",
            implementationVersion: "1",
            available: true,
          },
          {
            bindingKey: "binding:fixture.base",
            implementationId: "fixture.base.impl",
            implementationVersion: "1",
            available: true,
          },
        ],
      },
    ],
    [
      "non-boolean availability",
      {
        ...trustedEnv(),
        bindings: [
          {
            bindingKey: "binding:fixture.base",
            implementationId: "fixture.base.impl",
            implementationVersion: "1",
            available: "yes",
          },
        ],
      },
    ],
    [
      "throwing environment getter",
      Object.defineProperty({ ...trustedEnv() }, "authorization", {
        get() {
          throw new Error("env boom");
        },
      }),
    ],
  ];
  for (const [label, env] of envCases) {
    const result = await resolver.resolve(
      root,
      { target: "oak" },
      env as TrustedResolveEnvironment,
    );
    if (result.status === "resolved") {
      assert.fail(`${label}: unexpectedly resolved`);
    }
    assert.equal(result.status, "invalid", `${label}: status`);
    assert.equal(result.code, "invalid_input", `${label}: code`);
  }

  const withClosureLimits = createSkillResolver({
    registry: fixture.registry,
    context: agentContext,
    contractResolver: fixture.contractResolver,
    limits: { maxClosureNodes: 16 },
  });
  const limited = await withClosureLimits.resolve(
    root,
    { target: "oak" },
    trustedEnv(),
  );
  assert.equal(limited.status, "resolved");

  const withUndefinedLimits = createSkillResolver({
    registry: fixture.registry,
    context: agentContext,
    contractResolver: fixture.contractResolver,
    limits: { maxClosureNodes: undefined, maxInputBytes: undefined },
  });
  assert.equal(
    (
      await withUndefinedLimits.resolve(root, { target: "oak" }, trustedEnv())
    ).status,
    "resolved",
  );

  const optionCases: Array<[string, () => unknown, string]> = [
    ["null options", () => createSkillResolver(null as never), "options"],
    [
      "bad registry",
      () =>
        createSkillResolver({
          registry: {} as never,
          context: agentContext,
          contractResolver: fixture.contractResolver,
        }),
      "options.registry",
    ],
    [
      "bad context",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: null as never,
          contractResolver: fixture.contractResolver,
        }),
      "options.context",
    ],
    [
      "bad resolver",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: {} as never,
        }),
      "options.contractResolver",
    ],
    [
      "bad limits",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: fixture.contractResolver,
          limits: [] as never,
        }),
      "limits",
    ],
    [
      "zero input limit",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: fixture.contractResolver,
          limits: { maxInputBytes: 0 },
        }),
      "limits.maxInputBytes",
    ],
    [
      "zero closure limit",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: fixture.contractResolver,
          limits: { maxClosureNodes: 0 },
        }),
      "limits.maxClosureNodes",
    ],
    [
      "zero IR limit",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: fixture.contractResolver,
          limits: { maxNodes: 0 },
        }),
      "limits.maxNodes",
    ],
    [
      "zero diagnostics limit",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: fixture.contractResolver,
          limits: { maxDiagnostics: 0 },
        }),
      "limits.maxDiagnostics",
    ],
    [
      "misspelled limit",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: fixture.contractResolver,
          limits: { maxClosureNode: 16 } as never,
        }),
      "limits.maxClosureNode",
    ],
    [
      "unknown limit with undefined",
      () =>
        createSkillResolver({
          registry: fixture.registry,
          context: agentContext,
          contractResolver: fixture.contractResolver,
          limits: { bogus: undefined } as never,
        }),
      "limits.bogus",
    ],
  ];
  for (const [label, action, path] of optionCases) {
    assert.throws(
      () => action(),
      (error: unknown) =>
        error instanceof SkillValidationFailure && error.path === path,
      label,
    );
  }
});

test("resolver rejects budget overruns for nodes and calls", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const root = fixture.refs.root;
  const inputs = { target: "oak" };

  await expectFailure(
    await resolver.resolve(
      root,
      inputs,
      trustedEnv({ budget: trustedBudget({ maxClosureNodes: 2 }) }),
    ),
    "denied",
    "budget_exceeded",
    "closure node budget",
  );
  await expectFailure(
    await resolver.resolve(
      root,
      inputs,
      trustedEnv({ budget: trustedBudget({ maxCalls: 1 }) }),
    ),
    "denied",
    "budget_exceeded",
    "call budget",
  );
});

test("resolver bounds long inputSignature hints safely across UTF-16 surrogate pairs", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  // Build an inline-schema derived skill whose rendered signature exceeds 480
  // UTF-16 code units and places a surrogate pair (🎯) right across the cutoff.
  const prefix = "a".repeat(439);
  const wideDef: SkillDefinitionInput = {
    kind: "derived",
    namespace: "fixture.game",
    skillId: "wide",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: "Wide input signature test.",
    inputContract: contractRef("fixture.derived.input"),
    outputContract: contractRef("fixture.derived.output"),
    execution: {
      type: "derived",
      artifact: {
        id: "wide-ir",
        version: "1",
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          inputSchema: {
            type: "object",
            fields: {
              [`${prefix}🎯tail_field_name_exceeding_bound`]: { type: "string" },
            },
            additional: false,
          },
          root: {
            type: "call",
            callId: "c1",
            target: fixture.refs.base,
            inputs: {
              target: { type: "literal", value: "oak" },
            },
          },
          outputs: {
            result: { type: "ref", source: "call", callId: "c1", path: ["result"] },
          },
        }),
      },
    },
    dependencyRefs: [fixture.refs.base],
    lineage: { relation: "derived-from", sources: [fixture.refs.base] },
  };
  const wideRef = refOf(wideDef);
  await fixture.registry.createCandidate(
    {
      definition: wideDef,
      changeSummary: "wide schema",
      mutationId: "m-wide",
      expectedRevision: 0,
    },
    agentContext,
  );
  const resolver = resolverFor(fixture);
  const rejected = await resolver.resolve(wideRef, { bogus: 1 }, trustedEnv());
  expectFailure(rejected, "invalid", "contract_mismatch", "wide mismatch");
  if (rejected.status !== "resolved") {
    assert.ok(rejected.inputSignature !== undefined);
    assert.ok(rejected.inputSignature.length <= 480);
    assert.ok(
      rejected.inputSignature.endsWith(" ...(truncated; read inputContract)"),
    );
    // Verify no lone surrogate code units exist in the truncated string.
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rejected.inputSignature), false);
  }

  // Also cover the pure-ASCII (>480 chars, non-surrogate cut) truncation path.
  const asciiDef: SkillDefinitionInput = {
    ...wideDef,
    skillId: "wide-ascii",
    execution: {
      type: "derived",
      artifact: {
        id: "wide-ascii-ir",
        version: "1",
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          inputSchema: {
            type: "object",
            fields: {
              [`${"b".repeat(460)}_tail`]: { type: "string" },
            },
            additional: false,
          },
          root: {
            type: "call",
            callId: "c1",
            target: fixture.refs.base,
            inputs: {
              target: { type: "literal", value: "oak" },
            },
          },
          outputs: {
            result: { type: "ref", source: "call", callId: "c1", path: ["result"] },
          },
        }),
      },
    },
  };
  const asciiRef = refOf(asciiDef);
  await fixture.registry.createCandidate(
    {
      definition: asciiDef,
      changeSummary: "wide ascii schema",
      mutationId: "m-wide-ascii",
      expectedRevision: 0,
    },
    agentContext,
  );
  const rejectedAscii = await resolver.resolve(asciiRef, { bogus: 1 }, trustedEnv());
  expectFailure(rejectedAscii, "invalid", "contract_mismatch", "wide ascii mismatch");
  if (rejectedAscii.status !== "resolved") {
    assert.equal(rejectedAscii.inputSignature?.length, 480);
    assert.ok(
      rejectedAscii.inputSignature?.endsWith(" ...(truncated; read inputContract)"),
    );
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createSkillResolver,
  sequenceMatchesDescription,
  type SequencePlan,
} from "@ludensagent/capabilities/resolution";

import {
  agentContext,
  assertResolved,
  contractRef,
  createClosureFixture,
  expectFailure,
  refOf,
  trustedBudget,
  trustedEnv,
} from "./closure-helpers.ts";

function resolverFor(fixture: Awaited<ReturnType<typeof createClosureFixture>>) {
  return createSkillResolver({
    registry: fixture.registry,
    context: agentContext,
    contractResolver: fixture.contractResolver,
  });
}

test("resolver builds one fixed sequence with a synthetic root", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const plan: SequencePlan = {
    planId: "plan-1",
    steps: [
      {
        callId: "first",
        ref: fixture.refs.base,
        inputs: {
          target: { type: "literal", value: "oak" },
        },
      },
      {
        callId: "second",
        ref: fixture.refs.dep,
        inputs: {
          target: {
            type: "ref",
            source: "call",
            callId: "first",
            path: ["result"],
          },
        },
        condition: {
          op: "compare",
          cmp: "eq",
          left: {
            type: "ref",
            source: "call",
            callId: "first",
            path: ["result"],
          },
          right: { type: "literal", value: "oak" },
        },
      },
    ],
  };
  const result = await resolver.resolveSequence(plan, trustedEnv());
  assertResolved(result, "sequence");
  const description = result.description;
  assert.equal(description.root.namespace, "ludens.sequence");
  assert.equal(description.root.skillId, "plan-1");
  assert.equal(description.validator.validatorId, "ludens.sequence");
  assert.deepEqual(
    description.order.map((ref) => ref.skillId),
    ["plan-1", "base", "dep"],
  );
  const rootNode = description.nodes.find(
    (node) => node.ref.skillId === "plan-1"
  );
  assert.equal(rootNode?.kind, "derived");
  if (rootNode?.kind !== "derived") {
    assert.fail("the synthetic root must be a derived node");
  }
  assert.equal(rootNode.derived.kind, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(rootNode.derived.ir.root)), {
    type: "sequence",
    steps: [
      {
        type: "call",
        callId: "first",
        target: fixture.refs.base,
        inputs: { target: { type: "literal", value: "oak" } },
      },
      {
        type: "if",
        condition: {
          op: "compare",
          cmp: "eq",
          left: {
            type: "ref",
            source: "call",
            callId: "first",
            path: ["result"],
          },
          right: { type: "literal", value: "oak" },
        },
        then: {
          type: "call",
          callId: "second",
          target: fixture.refs.dep,
          inputs: {
            target: {
              type: "ref",
              source: "call",
              callId: "first",
              path: ["result"],
            },
          },
        },
        onFalse: "stop",
        onUnknown: "stop",
      },
    ],
  });
  // The dep step is derived with one call site; the two step calls plus that
  // site are three static calls. The shared base node is deduplicated, so the
  // fixed description has root + base + dep.
  assert.equal(description.budget.request.maxCalls, 3);
  assert.equal(description.budget.request.closureNodes, 3);
  assert.deepEqual(description.authorization.requiredNamespaces, [
    "fixture.game",
  ]);

  const matchSteps = plan.steps.map((step) => ({
    callId: step.callId,
    ref: step.ref,
    inputs: step.inputs,
    ...(step.condition === undefined ? {} : { condition: step.condition }),
  }));
  assert.equal(sequenceMatchesDescription(matchSteps, description), true);
  assert.equal(
    sequenceMatchesDescription(
      [{ ...matchSteps[0]!, inputs: { target: { type: "literal", value: "birch" } } }],
      description
    ),
    false
  );
  assert.equal(
    sequenceMatchesDescription(matchSteps.slice(0, 1), description),
    false
  );
});

test("a guarded step output can feed a later step", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const plan: SequencePlan = {
    planId: "guarded",
    steps: [
      {
        callId: "first",
        ref: fixture.refs.base,
        inputs: { target: { type: "literal", value: "oak" } },
      },
      {
        callId: "guarded",
        ref: fixture.refs.base,
        inputs: { target: { type: "literal", value: "oak" } },
        condition: {
          op: "compare",
          cmp: "eq",
          left: {
            type: "ref",
            source: "call",
            callId: "first",
            path: ["result"],
          },
          right: { type: "literal", value: "oak" },
        },
      },
      {
        callId: "last",
        ref: fixture.refs.base,
        inputs: {
          target: {
            type: "ref",
            source: "call",
            callId: "guarded",
            path: ["result"],
          },
        },
      },
    ],
  };
  assertResolved(
    await resolver.resolveSequence(plan, trustedEnv()),
    "guarded sequence"
  );
});

test("resolver rejects duplicate ids, forward references and bad inputs", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const base = (callId: string): SequencePlan["steps"][number] => ({
    callId,
    ref: fixture.refs.base,
    inputs: { target: { type: "literal", value: "oak" } },
  });
  const cases: Array<[string, SequencePlan, string, string | undefined]> = [
    [
      "duplicate id",
      { planId: "p", steps: [base("same"), base("same")] },
      "invalid_input",
      undefined,
    ],
    [
      "forward reference",
      {
        planId: "p",
        steps: [
          {
            callId: "first",
            ref: fixture.refs.base,
            inputs: {
              target: {
                type: "ref",
                source: "call",
                callId: "second",
                path: ["result"],
              },
            },
          },
          base("second"),
        ],
      },
      "dataflow_invalid",
      undefined,
    ],
    [
      "wrong literal type",
      {
        planId: "p",
        steps: [
          {
            callId: "first",
            ref: fixture.refs.base,
            inputs: { target: { type: "literal", value: 5 } },
          },
        ],
      },
      "contract_mismatch",
      "base(target: string)",
    ],
    [
      "guarded step condition failure",
      {
        planId: "p",
        steps: [
          base("first"),
          {
            callId: "guarded",
            ref: fixture.refs.base,
            inputs: { target: { type: "literal", value: "oak" } },
            condition: {
              op: "compare",
              cmp: "lt",
              left: {
                type: "ref",
                source: "call",
                callId: "first",
                path: ["result"],
              },
              right: { type: "literal", value: "oak" },
            },
          },
        ],
      },
      "dataflow_invalid",
      undefined,
    ],
    [
      "guarded step input mismatch",
      {
        planId: "p",
        steps: [
          base("first"),
          {
            callId: "guarded",
            ref: fixture.refs.base,
            inputs: { target: { type: "literal", value: 99 } },
            condition: {
              op: "compare",
              cmp: "eq",
              left: {
                type: "ref",
                source: "call",
                callId: "first",
                path: ["result"],
              },
              right: { type: "literal", value: "oak" },
            },
          },
        ],
      },
      "contract_mismatch",
      "base(target: string)",
    ],
  ];
  for (const [label, plan, code, expectedSig] of cases) {
    const failed = await resolver.resolveSequence(plan, trustedEnv());
    expectFailure(
      failed,
      "invalid",
      code as never,
      label
    );
    if (failed.status !== "resolved") {
      assert.equal(failed.inputSignature, expectedSig, label);
    }
  }
});

test("resolver bounds the serialized sequence inputs", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  expectFailure(
    await resolver.resolveSequence(
      {
        planId: "huge",
        steps: [
          {
            callId: "first",
            ref: fixture.refs.base,
            inputs: {
              target: { type: "literal", value: "x".repeat(70_000) },
            },
          },
        ],
      },
      trustedEnv()
    ),
    "invalid",
    "resolver_limit_exceeded",
    "byte limit"
  );
});

test("resolver enforces namespace and budget for every sequence step", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const plan: SequencePlan = {
    planId: "p",
    steps: [
      {
        callId: "first",
        ref: fixture.refs.base,
        inputs: { target: { type: "literal", value: "oak" } },
      },
      {
        callId: "second",
        ref: fixture.refs.dep,
        inputs: { target: { type: "literal", value: "oak" } },
      },
    ],
  };
  expectFailure(
    await resolver.resolveSequence(
      plan,
      trustedEnv({ allowedNamespaces: [] })
    ),
    "denied",
    "namespace_denied",
    "namespace"
  );
  expectFailure(
    await resolver.resolveSequence(
      plan,
      trustedEnv({ budget: trustedBudget({ maxCalls: 1 }) })
    ),
    "denied",
    "budget_exceeded",
    "budget"
  );
});

test("resolver enforces inline inputSchema on derived steps in resolveSequence", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const inlineDef = {
    kind: "derived" as const,
    namespace: "fixture.game",
    skillId: "seq-inline",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact" as const,
      scheme: "fixture-build",
      value: "r1",
    },
    description: "Derived skill with inline inputSchema for sequence test.",
    inputContract: contractRef("fixture.base.input"),
    outputContract: contractRef("fixture.base.output"),
    execution: {
      type: "derived" as const,
      artifact: {
        id: "seq-inline-ir",
        version: "1",
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          inputSchema: {
            type: "object",
            fields: {
              label: { type: "string" },
            },
            additional: false,
          },
          root: {
            type: "call",
            callId: "c1",
            target: fixture.refs.base,
            inputs: {
              target: { type: "ref", source: "input", path: ["label"] },
            },
          },
          outputs: {
            result: { type: "ref", source: "call", callId: "c1", path: ["result"] },
          },
        }),
      },
    },
    dependencyRefs: [fixture.refs.base],
    lineage: { relation: "derived-from" as const, sources: [fixture.refs.base] },
  };
  const inlineRef = refOf(inlineDef);
  await fixture.registry.createCandidate(
    {
      definition: inlineDef,
      changeSummary: "inline schema for sequence",
      mutationId: "m-seq-inline",
      expectedRevision: 0,
    },
    agentContext,
  );
  const resolver = resolverFor(fixture);
  const okRes = await resolver.resolveSequence(
    {
      planId: "p-inline-ok",
      steps: [
        {
          callId: "s1",
          ref: inlineRef,
          inputs: { label: { type: "literal", value: "oak" } },
        },
      ],
    },
    trustedEnv(),
  );
  assertResolved(okRes, "inline schema sequence valid");

  const badInlineRes = await resolver.resolveSequence(
    {
      planId: "p-inline-bad",
      steps: [
        {
          callId: "s1",
          ref: inlineRef,
          inputs: { label: { type: "literal", value: 123 } },
        },
      ],
    },
    trustedEnv(),
  );
  expectFailure(
    badInlineRes,
    "invalid",
    "contract_mismatch",
    "inline schema sequence rejects invalid input type",
  );
  if (badInlineRes.status !== "resolved") {
    assert.equal(badInlineRes.inputSignature, "seq-inline(label: string)");
  }
});

test("resolveIrProgram binds an event-typed IR tree with inputs, branches and bounds", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const inputSchema = {
    type: "object" as const,
    fields: {
      payload: {
        type: "object" as const,
        fields: {
          target: { type: "string" as const },
          urgent: { type: "boolean" as const },
        },
      },
    },
  };
  const validDoc = {
    format: "ludens.skill-ir" as const,
    schemaVersion: 1 as const,
    root: {
      type: "if" as const,
      condition: {
        op: "compare" as const,
        cmp: "eq" as const,
        left: { type: "ref" as const, source: "input" as const, path: ["payload", "urgent"] },
        right: { type: "literal" as const, value: true },
      },
      then: {
        type: "call" as const,
        callId: "c_then",
        target: fixture.refs.base,
        inputs: {
          target: { type: "ref" as const, source: "input" as const, path: ["payload", "target"] },
        },
      },
      else: {
        type: "call" as const,
        callId: "c_else",
        target: fixture.refs.dep,
        inputs: {
          target: { type: "literal" as const, value: "fallback" },
        },
      },
    },
    outputs: {},
  };

  const result = await resolver.resolveIrProgram(
    {
      planId: "reflex-ord-1",
      document: validDoc,
      inputSchema,
      inputs: { payload: { target: "creeper", urgent: true } },
    },
    trustedEnv(),
  );
  assertResolved(result, "valid IR program");
  assert.equal(result.description.root.namespace, "ludens.sequence");
  assert.equal(result.description.root.skillId, "reflex-ord-1");
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.description.inputs)),
    { payload: { target: "creeper", urgent: true } },
  );

  const failureCases: ReadonlyArray<{
    readonly label: string;
    readonly plan: unknown;
    readonly env?: ReturnType<typeof trustedEnv>;
    readonly status: "invalid" | "denied" | "unknown";
    readonly code: string;
  }> = [
    {
      label: "invalid planId",
      plan: { planId: "bad id!", document: validDoc, inputSchema, inputs: { payload: { target: "x", urgent: true } } },
      status: "invalid",
      code: "invalid_input",
    },
    {
      label: "non-object inputSchema",
      plan: { planId: "p1", document: validDoc, inputSchema: { type: "string" }, inputs: {} },
      status: "invalid",
      code: "invalid_input",
    },
    {
      label: "runtime input fails inputSchema",
      plan: { planId: "p2", document: validDoc, inputSchema, inputs: { payload: { target: 99, urgent: true } } },
      status: "invalid",
      code: "contract_mismatch",
    },
    {
      label: "IR dataflow references missing event path",
      plan: {
        planId: "p3",
        document: {
          format: "ludens.skill-ir",
          schemaVersion: 1,
          root: {
            type: "call",
            callId: "c1",
            target: fixture.refs.base,
            inputs: { target: { type: "ref", source: "input", path: ["payload", "missing"] } },
          },
          outputs: {},
        },
        inputSchema,
        inputs: { payload: { target: "x", urgent: true } },
      },
      status: "invalid",
      code: "dataflow_invalid",
    },
    {
      label: "namespace denied",
      plan: { planId: "p4", document: validDoc, inputSchema, inputs: { payload: { target: "x", urgent: true } } },
      env: trustedEnv({ allowedNamespaces: [] }),
      status: "denied",
      code: "namespace_denied",
    },
    {
      label: "budget exceeded",
      plan: { planId: "p5", document: validDoc, inputSchema, inputs: { payload: { target: "x", urgent: true } } },
      env: trustedEnv({ budget: trustedBudget({ maxCalls: 1 }) }),
      status: "denied",
      code: "budget_exceeded",
    },
    {
      label: "missing actualGameVersion",
      plan: { planId: "p6", document: validDoc, inputSchema, inputs: { payload: { target: "x", urgent: true } } },
      env: trustedEnv({ actualGameVersion: undefined }),
      status: "unknown",
      code: "version_unknown",
    },
    {
      label: "plan.limits.maxNodes rejects oversized IR program",
      plan: {
        planId: "p7",
        document: validDoc,
        inputSchema,
        inputs: { payload: { target: "x", urgent: true } },
        limits: { maxNodes: 1 },
      },
      status: "invalid",
      code: "resolver_limit_exceeded",
    },
  ];
  for (const row of failureCases) {
    expectFailure(
      await resolver.resolveIrProgram(row.plan as never, row.env ?? trustedEnv()),
      row.status,
      row.code as never,
      row.label,
    );
  }
});

test("resolver propagates sequence onError policy, aligns guarded when.onUnknown, and rejects invalid onError", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const resolver = resolverFor(fixture);
  const plan: SequencePlan = {
    planId: "plan-continue",
    onError: "continue",
    steps: [
      {
        callId: "first",
        ref: fixture.refs.base,
        inputs: { target: { type: "literal", value: "oak" } },
      },
      {
        callId: "second",
        ref: fixture.refs.base,
        inputs: { target: { type: "literal", value: "birch" } },
        condition: {
          op: "compare",
          cmp: "eq",
          left: { type: "ref", source: "call", callId: "first", path: ["result"] },
          right: { type: "literal", value: "oak" },
        },
      },
    ],
  };
  const resolved = await resolver.resolveSequence(plan, trustedEnv());
  assertResolved(resolved, "continue sequence");
  const rootNode = resolved.description.nodes.find((node) => node.ref.skillId === "plan-continue");
  assert.equal(rootNode?.kind, "derived");
  if (rootNode?.kind !== "derived") assert.fail("expected derived synthetic root");
  assert.equal(rootNode.derived.kind, undefined);
  if (rootNode.derived.kind === "js") assert.fail("expected IR derived root");
  assert.equal(rootNode.derived.ir.root.type, "sequence");
  if (rootNode.derived.ir.root.type !== "sequence") assert.fail("expected sequence root");
  assert.equal(rootNode.derived.ir.root.onError, "continue");
  assert.equal(rootNode.derived.ir.root.steps[1]?.type, "if");
  if (rootNode.derived.ir.root.steps[1]?.type === "if") {
    assert.equal(rootNode.derived.ir.root.steps[1].onUnknown, "continue");
    assert.equal(rootNode.derived.ir.root.steps[1].onFalse, "stop");
  }

  expectFailure(
    await resolver.resolveSequence(
      { ...plan, planId: "plan-bad-on-error", onError: "retry" as never },
      trustedEnv()
    ),
    "invalid",
    "invalid_input",
    "invalid onError"
  );
});

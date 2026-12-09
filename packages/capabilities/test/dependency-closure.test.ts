import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  buildSkillClosure,
  type SkillClosureResult,
} from "@ludensagent/capabilities/resolution/dependency-graph";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";

import {
  agentContext,
  baseDefinition,
  contractMap,
  createClosureFixture,
  derivedDefinition,
  fakeBaseView,
  fakeDerivedView,
  fakeReader,
  fakeRef,
  providerContext,
  refOf,
  contractResolverFor,
} from "./closure-helpers.ts";

function expectFailure(
  result: SkillClosureResult,
  status: "invalid" | "unknown" | "unavailable",
  code: string,
  label: string,
): void {
  if (result.status === "valid") {
    assert.fail(`${label}: unexpectedly valid`);
  }
  assert.equal(result.status, status, `${label}: status`);
  assert.equal(result.diagnostics[0]?.code, code, `${label}: code`);
}

test("closure resolves a real exact-ref chain deterministically", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const first = await buildSkillClosure(fixture.refs.root, {
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
  });
  assert.equal(first.status, "valid");
  if (first.status !== "valid") {
    assert.fail("valid closure was rejected");
  }
  assert.equal(first.nodes.length, 3);
  assert.equal(first.edges.length, 2);
  assert.deepEqual(first.validator, {
    validatorId: "ludens.skill-validator",
    validatorVersion: "1",
  });
  assert.deepEqual(
    first.nodes.map((node) => node.ref.skillId).sort(),
    ["base", "dep", "root"],
  );
  assert.deepEqual(
    first.order.map((ref) => ref.skillId),
    ["base", "dep", "root"],
  );
  const rootNode = first.nodes.find(
    (node) => skillRefKey(node.ref) === skillRefKey(fixture.refs.root),
  );
  assert.deepEqual(rootNode?.analysis.directDependencyRefs, [fixture.refs.dep]);

  const second = await buildSkillClosure(fixture.refs.root, {
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
  });
  assert.equal(second.status, "valid");
  if (second.status === "valid") {
    assert.equal(second.fingerprint, first.fingerprint);
    assert.deepEqual(second.order, first.order);
    assert.deepEqual(second.edges, first.edges);
  }

  const depClosure = await buildSkillClosure(fixture.refs.dep, {
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
  });
  assert.equal(depClosure.status, "valid");
  if (depClosure.status === "valid") {
    assert.notEqual(
      depClosure.fingerprint,
      first.fingerprint,
      "different closures have different fingerprints",
    );
  }
});

test("closure deduplicates exact nodes and edges in a diamond", async () => {
  const c = fakeRef("c", "c");
  const a = fakeRef("a", "a");
  const b = fakeRef("b", "b");
  const root = fakeRef("root", "d");
  const views = [
    fakeDerivedView(root, [a, b]),
    fakeDerivedView(a, [c]),
    fakeDerivedView(b, [c]),
    fakeBaseView(c),
  ];
  const result = await buildSkillClosure(root, {
    reader: fakeReader(views),
    contractResolver: contractResolverFor(contractMap()),
  });
  assert.equal(result.status, "valid");
  if (result.status !== "valid") {
    assert.fail("diamond closure was rejected");
  }
  assert.equal(result.nodes.length, 4);
  assert.equal(result.edges.length, 4);
  assert.equal(
    result.nodes.filter((node) => node.ref.skillId === "c").length,
    1,
  );
  assert.deepEqual(
    result.order.map((ref) => ref.skillId),
    ["c", "a", "b", "root"],
  );
});

test("closure detects self, indirect, and cross-version cycles", async () => {
  const cases: Array<[string, SkillRef, ReturnType<typeof fakeReader>]> = [];
  const selfRef = fakeRef("self", "1");
  cases.push([
    "self cycle",
    selfRef,
    fakeReader([fakeDerivedView(selfRef, selfRef)]),
  ]);

  const a = fakeRef("a", "2");
  const b = fakeRef("b", "3");
  cases.push([
    "indirect cycle",
    a,
    fakeReader([fakeDerivedView(a, b), fakeDerivedView(b, a)]),
  ]);

  const c = fakeRef("c", "7");
  const d = fakeRef("d", "8");
  const e = fakeRef("e", "9");
  cases.push([
    "three-node cycle",
    c,
    fakeReader([
      fakeDerivedView(c, d),
      fakeDerivedView(d, e),
      fakeDerivedView(e, c),
    ]),
  ]);

  const a1 = fakeRef("cross", "4", "1.0.0");
  const a2 = fakeRef("cross", "5", "2.0.0");
  const b1 = fakeRef("cross-b", "6", "1.0.0");
  cases.push([
    "cross-version cycle",
    a1,
    fakeReader([
      fakeDerivedView(a1, b1),
      fakeDerivedView(b1, a2),
      fakeDerivedView(a2, b1),
    ]),
  ]);

  for (const [label, root, reader] of cases) {
    const result = await buildSkillClosure(root, {
      reader,
      contractResolver: contractResolverFor(contractMap()),
    });
    expectFailure(result, "invalid", "dependency_cycle", label);
    if (result.status !== "valid") {
      assert.ok(
        (result.diagnostics[0]?.message.length ?? 0) > 0,
        `${label}: cycle message`,
      );
    }
  }
});

test("closure fails closed on missing and mismatched nodes", async () => {
  const a = fakeRef("a", "7");
  const b = fakeRef("b", "8");
  const missing = await buildSkillClosure(a, {
    reader: fakeReader([fakeDerivedView(a, b)]),
    contractResolver: contractResolverFor(contractMap()),
  });
  expectFailure(missing, "invalid", "skill_not_found", "missing dependency");

  const viewA = fakeDerivedView(a, b);
  const mismatchedReader = {
    async getExact() {
      return viewA;
    },
  };
  const mismatched = await buildSkillClosure(a, {
    reader: mismatchedReader,
    contractResolver: contractResolverFor(contractMap()),
  });
  expectFailure(
    mismatched,
    "invalid",
    "content_identity_mismatch",
    "identity mismatch",
  );
});

test("closure enforces node, edge, depth, and artifact-byte limits", async () => {
  const c = fakeRef("limit-c", "a");
  const b = fakeRef("limit-b", "b");
  const a = fakeRef("limit-a", "c");
  const root = fakeRef("limit-root", "d");
  const chain = [
    fakeDerivedView(root, a),
    fakeDerivedView(a, b),
    fakeDerivedView(b, c),
    fakeBaseView(c),
  ];
  const resolver = contractResolverFor(contractMap());

  const nodeLimit = await buildSkillClosure(root, {
    reader: fakeReader(chain),
    contractResolver: resolver,
    limits: { maxClosureNodes: 2 },
  });
  expectFailure(
    nodeLimit,
    "invalid",
    "dependency_limit_exceeded",
    "node limit",
  );

  const depthLimit = await buildSkillClosure(root, {
    reader: fakeReader(chain),
    contractResolver: resolver,
    limits: { maxClosureDepth: 1 },
  });
  expectFailure(
    depthLimit,
    "invalid",
    "dependency_limit_exceeded",
    "depth limit",
  );

  const d = fakeRef("limit-d", "e");
  const e = fakeRef("limit-e", "f");
  const star = fakeRef("limit-star", "1");
  const diamond = [
    fakeDerivedView(star, [d, e]),
    fakeBaseView(d),
    fakeBaseView(e),
  ];
  const edgeLimit = await buildSkillClosure(star, {
    reader: fakeReader(diamond),
    contractResolver: resolver,
    limits: { maxClosureEdges: 1 },
  });
  expectFailure(
    edgeLimit,
    "invalid",
    "dependency_limit_exceeded",
    "edge limit",
  );

  const byteLimit = await buildSkillClosure(root, {
    reader: fakeReader(chain),
    contractResolver: resolver,
    limits: { maxTotalArtifactBytes: 10 },
  });
  expectFailure(
    byteLimit,
    "invalid",
    "dependency_limit_exceeded",
    "artifact byte limit",
  );
});

test("closure validates options and closure limits", async () => {
  const root = fakeRef("options", "1");
  const resolver = contractResolverFor(contractMap());
  const reader = fakeReader([fakeBaseView(root)]);

  await assert.rejects(
    buildSkillClosure(root, null as never),
    (error: unknown) =>
      error instanceof SkillValidationFailure && error.path === "options",
  );
  await assert.rejects(
    buildSkillClosure(root, {
      reader: {} as never,
      contractResolver: resolver,
    }),
    (error: unknown) =>
      error instanceof SkillValidationFailure && error.path === "options.reader",
  );
  await assert.rejects(
    buildSkillClosure(root, {
      reader: null as never,
      contractResolver: resolver,
    }),
    (error: unknown) =>
      error instanceof SkillValidationFailure && error.path === "options.reader",
  );
  await assert.rejects(
    buildSkillClosure(root, {
      reader,
      contractResolver: {} as never,
    }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "options.contractResolver",
  );
  await assert.rejects(
    buildSkillClosure(root, {
      reader,
      contractResolver: null as never,
    }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "options.contractResolver",
  );
  for (const limits of [1, null, []] as const) {
    await assert.rejects(
      buildSkillClosure(root, {
        reader,
        contractResolver: resolver,
        limits: limits as never,
      }),
      (error: unknown) =>
        error instanceof SkillValidationFailure && error.path === "limits",
    );
  }
  await assert.rejects(
    buildSkillClosure(root, {
      reader,
      contractResolver: resolver,
      limits: { maxClosureNodes: 0 },
    }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "limits.maxClosureNodes",
  );
  await assert.rejects(
    buildSkillClosure(root, {
      reader,
      contractResolver: resolver,
      limits: { unknown: 1 } as never,
    }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "limits.unknown",
  );
  await assert.rejects(
    buildSkillClosure(root, {
      reader,
      contractResolver: resolver,
      limits: { unknown: undefined } as never,
    }),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.path === "limits.unknown",
  );

  const defaults = await buildSkillClosure(root, {
    reader,
    contractResolver: resolver,
    limits: { maxClosureNodes: undefined },
  });
  assert.equal(defaults.status, "valid");

  const withValidationLimits = await buildSkillClosure(root, {
    reader,
    contractResolver: resolver,
    limits: { maxClosureNodes: 16, maxDiagnostics: 8 },
  });
  assert.equal(withValidationLimits.status, "valid");
});

test("closure detects the same logical version with different content hashes", async () => {
  const a1 = fakeRef("same-version", "1", "1.0.0");
  const a2 = fakeRef("same-version", "2", "1.0.0");
  const root = fakeRef("conflict-root", "3");
  const result = await buildSkillClosure(root, {
    reader: fakeReader([
      fakeDerivedView(root, [a1, a2]),
      fakeBaseView(a1),
      fakeBaseView(a2),
    ]),
    contractResolver: contractResolverFor(contractMap()),
  });
  expectFailure(
    result,
    "invalid",
    "content_identity_mismatch",
    "same logical version, different hash",
  );
});

test("closure keeps different versions of one Skill as distinct nodes", async () => {
  const v1 = fakeRef("versioned", "4", "1.0.0");
  const v2 = fakeRef("versioned", "5", "2.0.0");
  const root = fakeRef("version-root", "6");
  const result = await buildSkillClosure(root, {
    reader: fakeReader([
      fakeDerivedView(root, [v1, v2]),
      fakeBaseView(v1),
      fakeBaseView(v2),
    ]),
    contractResolver: contractResolverFor(contractMap()),
  });
  assert.equal(result.status, "valid");
  if (result.status === "valid") {
    assert.equal(result.nodes.length, 3);
    assert.equal(result.edges.length, 2);
  }
});

test("closure follows dependencies declared by a base Skill", async () => {
  const dep = fakeRef("base-dep", "7");
  const root = fakeRef("base-root", "8");
  const result = await buildSkillClosure(root, {
    reader: fakeReader([
      fakeBaseView(root, [dep]),
      fakeBaseView(dep),
    ]),
    contractResolver: contractResolverFor(contractMap()),
  });
  assert.equal(result.status, "valid");
  if (result.status === "valid") {
    assert.equal(result.nodes.length, 2);
    assert.equal(result.edges.length, 1);
    assert.deepEqual(
      result.order.map((ref) => ref.skillId),
      ["base-dep", "base-root"],
    );
  }
});

test("closure deduplicates repeated edges from duplicate declarations", async () => {
  const c = fakeRef("dup-c", "1");
  const root = fakeRef("dup-root", "2");
  const result = await buildSkillClosure(root, {
    reader: fakeReader([
      fakeDerivedView(root, [c, c]),
      fakeBaseView(c),
    ]),
    contractResolver: contractResolverFor(contractMap()),
  });
  assert.equal(result.status, "valid");
  if (result.status === "valid") {
    assert.equal(result.nodes.length, 2);
    assert.equal(result.edges.length, 1);
  }
});

test("closure fails closed when a trusted reader returns malformed node data", async () => {
  const root = fakeRef("malformed", "9");
  const view = fakeBaseView(root);
  const failures: unknown[] = [
    new Error("dependency iteration failed"),
    "dependency iteration failed",
  ];
  for (const thrown of failures) {
    const throwing = {
      [Symbol.iterator]() {
        throw thrown;
      },
    };
    const malformedView = {
      ...view,
      definition: {
        ...view.definition,
        dependencyRefs: throwing,
      },
    } as never;
    const reader = {
      async getExact() {
        return malformedView;
      },
    };
    const result = await buildSkillClosure(root, {
      reader,
      contractResolver: contractResolverFor(contractMap()),
    });
    expectFailure(
      result,
      "unavailable",
      "validation_unavailable",
      "malformed reader",
    );
  }
});

test("closure excludes lineage-only sources from runtime dependencies", async (t) => {
  const fixture = await createClosureFixture();
  t.after(() => fixture.registry.close());
  const source = baseDefinition("source");
  const sourceRef = refOf(source);
  await fixture.registry.registerBase(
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

  const rootWithLineage = derivedDefinition(
    "lineage-root",
    fixture.refs.dep,
    [fixture.refs.dep, sourceRef],
  );
  const rootRef = refOf(rootWithLineage);
  await fixture.registry.createCandidate(
    {
      definition: rootWithLineage,
      changeSummary: "lineage root",
      mutationId: "m-lineage-root",
      expectedRevision: 0,
    },
    agentContext,
  );
  const result = await buildSkillClosure(rootRef, {
    reader: fixture.reader,
    contractResolver: fixture.contractResolver,
  });
  assert.equal(result.status, "valid");
  if (result.status === "valid") {
    assert.equal(
      result.nodes.some(
        (node) => skillRefKey(node.ref) === skillRefKey(sourceRef),
      ),
      false,
      "lineage-only source is not a runtime node",
    );
    assert.equal(result.nodes.length, 3);
  }
});

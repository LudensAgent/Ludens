import assert from "node:assert/strict";
import test from "node:test";
import { createSkillResolver } from "@ludensagent/capabilities/resolution";
import type { SkillJsDocument } from "@ludensagent/capabilities/js";
import { buildSkillClosure } from "@ludensagent/capabilities/resolution/dependency-graph";
import { toDiscoveryItem } from "@ludensagent/capabilities/discovery/projection";
import {
  analyzeSkillConflicts,
  compareSkills,
  mapTrialEvidence,
} from "@ludensagent/capabilities/evolution";
import {
  agentContext,
  assertResolved,
  createClosureFixture,
  derivedDefinition,
  contractMap,
  contractResolverFor,
  fakeBaseView,
  fakeDerivedView,
  fakeReader,
  fakeRef,
  trustedEnv,
} from "./closure-helpers.ts";

const root = fakeRef("derived", "a"),
  base = fakeRef("base", "b");
const js = {
  format: "ludens.skill-js",
  schemaVersion: 1,
  inputSchema: { type: "object", fields: { name: { type: "string" } } },
  outputSchema: { type: "object", fields: { done: { type: "boolean" } } },
  dependencies: { observe: base },
  code: "return {done: inputs.name.length > 0};",
  verify:
    "const r = await api.call('observe', {target:inputs.name}); return {ok: output.done && r.ok && r.output.result.length > 0};",
} as const satisfies SkillJsDocument;
function jsView(ref = root, document: SkillJsDocument) {
  const view = fakeDerivedView(ref, Object.values(document.dependencies));
  assert.equal(view.definition.kind, "derived");
  const execution = view.definition.execution;
  return {
    ...view,
    definition: {
      ...view.definition,
      execution: {
        ...execution,
        artifact: { ...execution.artifact, content: JSON.stringify(document) },
      },
    },
  };
}
test("resolution pins JS contracts, signatures, fingerprints and verify permissions", async () => {
  const { registry, contractResolver, refs } = await createClosureFixture();
  const definition = derivedDefinition("js-root", refs.base);
  const saved = await registry.createCandidate(
    {
      definition: {
        ...definition,
        execution: {
          type: "derived",
          artifact: {
            ...definition.execution.artifact,
            content: JSON.stringify({
              ...js,
              dependencies: { observe: refs.base },
            }),
          },
        },
      },
      changeSummary: "JS verifier",
      mutationId: "js-root",
      expectedRevision: 0,
    },
    agentContext,
  );
  const root = saved.ref;
  const resolver = createSkillResolver({
    registry,
    context: agentContext,
    contractResolver,
  });
  const env = trustedEnv();
  const result = await resolver.resolve(root, { name: "fixture" }, env);
  assertResolved(result, "JS root");
  const fixed = result.description.nodes.find(
    (node) => node.kind === "derived",
  );
  assert.ok(fixed?.kind === "derived" && fixed.derived.kind === "js");
  assert.equal(fixed.derived.callSites, 1);
  assert.equal(fixed.derived.maxCalls, 1);
  assert.equal(fixed.derived.maxDurationMs, 60_000);
  assert.deepEqual(
    JSON.parse(JSON.stringify(fixed.derived.outputSchema)),
    js.outputSchema,
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(fixed.derived.dependencyInputSchemas.observe)),
    { type: "object", fields: { target: { type: "string" } } },
  );
  assert.equal(
    result.description.budget.request.runtimeEnforcementRequired,
    true,
  );
  const repeat = await resolver.resolve(root, { name: "fixture" }, env);
  assertResolved(repeat, "same JS root");
  assert.equal(result.description.fingerprint, repeat.description.fingerprint);
  assert.match(result.inputSignature ?? "", /name/);
  const invalid = await resolver.resolve(root, { target: "fixture" }, env);
  assert.equal(invalid.status, "invalid");
  assert.equal(invalid.inputSignature, result.inputSignature);
  const denied = await resolver.resolve(
    root,
    { name: "fixture" },
    { ...env, bindings: env.bindings.map((b) => ({ ...b, readOnly: false })) },
  );
  assert.equal(denied.status, "denied");
  assert.equal(denied.code, "permission_denied");
  const view = await registry.getExact(root, agentContext);
  const item = toDiscoveryItem(
    { ...view, ref: root, kind: "derived", release: null, candidate: null },
    env.actualGameVersion,
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(item.inlineInputSchema)),
    js.inputSchema,
  );
  assert.equal(item.artifactFormat, "ludens.skill-js");
  assert.equal(item.hasVerify, true);
  const reader = {
    getExact: (ref: typeof root) => registry.getExact(ref, agentContext),
  };
  const comparison = await compareSkills(
    reader,
    {
      async getEvidenceRecord() {
        return null;
      },
    },
    { subjects: [{ ref: root }, { ref: refs.dep }] },
  );
  assert.deepEqual(
    comparison.subjects.map((s) => s.profile.ir?.format).sort(),
    ["ludens.skill-ir", "ludens.skill-js"],
  );
  const conflicts = await analyzeSkillConflicts(reader, {
    subjects: [root, refs.dep],
  });
  assert.equal(conflicts.report.completeness, "complete");
});
test("mixed closure pins alias-specific schemas and declared JS budgets", async () => {
  const bridge = fakeRef("bridge", "c");
  const leaf = fakeRef("leaf", "d");
  const jsCaller = jsView(root, {
    format: "ludens.skill-js",
    schemaVersion: 1,
    dependencies: { bridge },
    code: "const r=await api.call('bridge',inputs); return {result:r.ok ? r.output.result : ''};",
    limits: { maxCalls: 6 },
  });
  const jsLeaf = jsView(leaf, {
    format: "ludens.skill-js",
    schemaVersion: 1,
    dependencies: { observe: base },
    code: "const r=await api.call('observe',inputs); return {result:r.ok ? r.output.result : ''};",
  });
  const views = [
    jsCaller,
    fakeDerivedView(bridge, leaf),
    jsLeaf,
    fakeBaseView(base),
  ];
  const result = await buildSkillClosure(root, {
    reader: fakeReader(views),
    contractResolver: contractResolverFor(contractMap()),
  });
  assert.equal(result.status, "valid");
  assert.deepEqual(
    result.order.map((ref) => ref.skillId),
    ["base", "leaf", "bridge", "derived"],
  );
  assert.deepEqual(
    result.nodes.find((n) => n.ref.skillId === "derived")?.js?.limits,
    { maxCalls: 6 },
  );
});
test("JS closure detects cycles through either derived representation", async () => {
  for (const format of ["js", "ir"]) {
    const doc: SkillJsDocument = {
      format: "ludens.skill-js",
      schemaVersion: 1,
      dependencies: { next: base },
      code: "const r = await api.call('next', inputs); return {result:r.ok ? r.output.result : ''};",
    };
    const target = jsView(root, doc);
    const caller =
      format === "ir"
        ? fakeDerivedView(base, root)
        : jsView(base, { ...doc, dependencies: { next: root } });
    const result = await buildSkillClosure(root, {
      reader: fakeReader([target, caller]),
      contractResolver: contractResolverFor(contractMap()),
    });
    assert.equal(result.status, "invalid", format);
    assert.equal(result.diagnostics[0]?.code, "dependency_cycle", format);
  }
});
test("trial verification uses complete execution evidence", () => {
  for (const [verifyPassed, outcome] of [
    [true, "observed"],
    [false, "failed"],
    [undefined, "inconclusive"],
  ] as const) {
    const actual = mapTrialEvidence(
      {
        executionId: "execution",
        root,
        status: "completed",
        completeness: "complete",
        output: { done: true },
        evidenceRefs: ["observation"],
        gameVersion: { scheme: "fixture", value: "1" },
        environmentRevision: "1",
        callStatuses: [],
        ...(verifyPassed === undefined ? {} : { verifyPassed }),
      },
      {
        outputSchema: { type: "object", fields: { done: { type: "boolean" } } },
        requiredOutputKeys: ["done"],
        expectedLiterals: {},
      },
    );
    assert.equal(actual.outcome, outcome, String(verifyPassed));
  }
});

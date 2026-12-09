import assert from "node:assert/strict";
import { fakeRef, contractMap } from "./closure-helpers.ts";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import test from "node:test";
import {
  detectDerivedArtifactFormat,
  parseSkillJs,
  validateJsDocument,
  type SkillJsDocument,
} from "@ludensagent/capabilities/js";

const artifact: SkillJsDocument = {
  format: "ludens.skill-js",
  schemaVersion: 1,
  dependencies: {},
  code: "return {};",
};
test("JS artifacts accept pure computations and reject malformed declarations", () => {
  assert.equal(parseSkillJs(JSON.stringify(artifact)).ok, true);
  for (const [source, format] of [
    ["bad JSON", null],
    ["[]", null],
    [JSON.stringify(artifact), "ludens.skill-js"],
  ] as const) {
    assert.equal(detectDerivedArtifactFormat(source), format);
  }
  const ref = fakeRef("read", "a");
  const withDependency = JSON.stringify({
    ...artifact,
    dependencies: { read: ref },
    limits: { maxCalls: 1, maxDurationMs: 180_000 },
  });
  assert.equal(parseSkillJs(withDependency).ok, true);
  assert.equal(
    parseSkillJs(withDependency, { maxExecutionMs: 1_000 }).ok,
    false,
  );
  assert.equal(parseSkillJs(withDependency, { maxDependencies: 0 }).ok, false);
  const capped = parseSkillJs(JSON.stringify(artifact), {
    maxExecutionMs: 5_000,
    maxTotalSleepMs: 400,
    maxSleepMsPerCall: 100,
  });
  assert.ok(capped.ok);
  assert.deepEqual(capped.document.limits, {
    maxDurationMs: 5_000,
    maxTotalSleepMs: 400,
    maxSleepMsPerCall: 100,
  });
  for (const patch of [
    { format: "unknown" },
    { schemaVersion: 2 },
    { dependencies: null },
    { inputSchema: { type: "unrecognized" } },
    { outputSchema: { type: "array" } },
    { code: " ".repeat(12_289) },
    { verify: "x".repeat(4_097) },
    { limits: { maxDurationMs: 99 } },
    { limits: { maxSleepMsPerCall: 10_001 } },
    { limits: { maxTotalSleepMs: 60_001 } },
    { limits: { maxCalls: 1.2 } },
    { limits: { unsupported: 1 } },
    { code: "" },
    { verify: "" },
    { unknown: true },
    { limits: { maxCalls: 65 } },
    { dependencies: { "bad alias": {} } },
  ]) {
    assert.equal(
      parseSkillJs(JSON.stringify({ ...artifact, ...patch })).ok,
      false,
      JSON.stringify(patch),
    );
  }
});

test("an unsupported JS runtime limit reports the field and the allowed keys", () => {
  const parsed = parseSkillJs(JSON.stringify({
    ...artifact,
    limits: { maxWallTimeMs: 1_000 },
  }));
  assert.ok(!parsed.ok);
  const { path, message } = parsed.diagnostics[0];
  assert.match(`${path}: ${message}`, /js\.limits\.maxWallTimeMs/);
  for (const key of ["maxCalls", "maxDurationMs", "maxSleepMsPerCall", "maxTotalSleepMs"]) {
    assert.ok(message.includes(key), `missing ${key} in "${message}"`);
  }
});

const empty = { type: "object", fields: {} } as const;
const dependency = fakeRef("read", "a");
const contract = contractMap().get("fixture.base.input@1")!;
const inputs = {
  type: "object",
  fields: {
    names: { type: "array", items: { type: "string" } },
    mode: { type: "string", enum: ["first", "last"] },
    extra: { type: "object", fields: {}, additional: true },
  },
  optional: ["extra"],
} as const;
const valid = {
  document: {
    ...artifact,
    dependencies: { read: dependency },
    code: "const r = await api.call(`read`, {target:inputs.names[0]}); return {result:r.ok ? r.output.result : ''};",
    verify:
      "const r = await api.call('read',{target:inputs.names[0]}); return {ok:r.ok && r.output.result === output.result,evidence:inputs.extra};",
  },
  input: inputs,
  output: contract.output,
  dependencyRefs: [dependency],
  callContracts: new Map([
    [skillRefKey(dependency), { input: contract, output: contract }],
  ]),
};
test("JS validates both bodies against the pinned dependency and summarizes their call sites", () => {
  const facts = validateJsDocument(valid);
  assert.equal(facts.callSites, 2);
  assert.equal(facts.verifyCallSites, 1);
  assert.deepEqual(facts.referencedAliases, ["read"]);
  assert.deepEqual(facts.verifyCallTargets, [dependency]);
  for (const [label, patch, diagnostic] of [
    [
      "missing alias",
      { document: { ...valid.document, dependencies: {} } },
      "dependency_missing",
    ],
    ["extra alias", { dependencyRefs: [] }, "dependency_mismatch"],
    [
      "different hash",
      { dependencyRefs: [fakeRef("read", "b")] },
      "dependency_mismatch",
    ],
    ["absent contract", { callContracts: new Map() }, "dependency_missing"],
    ["call sites", { limits: { maxCallSites: 1 } }, "invalid_ir"],
    ["depth", { limits: { maxAstDepth: 2 } }, "invalid_ir"],
    [
      "wrong input",
      {
        document: {
          ...valid.document,
          code: "\nawait api.call('read', {target:false}); return {result:'ok'};",
        },
      },
      "dataflow_invalid",
    ],
    [
      "unnarrowed call output access",
      {
        document: {
          ...valid.document,
          code: "const r = await api.call('read', {target:inputs.names[0]}); return {result:r.output.result};",
        },
      },
      "dataflow_invalid",
    ],
    [
      "negative sleep",
      {
        document: {
          ...valid.document,
          code: "await api.sleep(-1); return {result:'ok'};",
        },
      },
      "invalid_ir",
    ],
    [
      "missing root return",
      { document: { ...valid.document, code: "function inner(){return 1;}" } },
      "invalid_ir",
    ],
    [
      "missing verify return",
      { document: { ...valid.document, verify: "api.log('checked');" } },
      "invalid_ir",
    ],
  ] as const) {
    assert.throws(
      () => validateJsDocument({ ...valid, ...patch }),
      { code: diagnostic },
      label,
    );
  }
});
test("types standard string matching, replacement, and RegExp captures", () => {
  validateJsDocument({
    ...valid,
    document: { ...valid.document, code: [
      "const name = inputs.names[0];",
      "const match = name.match(/item(\\d+)/);",
      "const capture = /item(\\d+)/.exec(name);",
      "const trimmed = name.replace(/item/, (substring) => substring.trim());",
      "return {result: /item/.test(trimmed) && capture && match ? trimmed.replace(match[0], capture[1]) : trimmed};",
    ].join("\n") },
  });
});

test("types standard object, number, string, and array operations", () => {
  const code = [
    "const keys = inputs.names.flatMap(name => [name.padStart(3, '0').padEnd(4, '!')]);",
    "const removed = keys.splice(0, 1, 'first');",
    "keys.unshift('start');",
    "const first = keys.shift();",
    "const totals = Object.fromEntries(keys.map(key => [key, key.lastIndexOf('!')]));",
    "const edited = Object.assign({first}, { removed }, { count: totals.start + 1 });",
    "const copied = Object.assign({}, { min: Number.MIN_SAFE_INTEGER }, { max: Number.MAX_SAFE_INTEGER }, { nan: Number.NaN });",
    "const summary = Object.assign({name: edited.first}, { repeat: '!'.repeat(keys.flat().length) });",
    "return {result: summary.name + summary.repeat + edited.count + Number(copied.nan)};",
  ].join("\n");
  validateJsDocument({
    ...valid,
    dependencyRefs: [],
    document: { ...artifact, code },
  });
});

test("reports up to five source-located type errors across code and verify", () => {
  const code = ["one", "two", "three"].map((field) => `inputs.${field};`).join("\n");
  assert.throws(() => validateJsDocument({
    ...valid,
    document: { ...valid.document, code: code + "\nreturn {result:'ok'};",
      verify: "inputs.four;\ninputs.five;\ninputs.six;\nreturn {ok:true};" },
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    for (const [location, field] of [["code:line:1", "one"], ["code:line:2", "two"],
      ["code:line:3", "three"], ["verify:line:1", "four"], ["verify:line:2", "five"]]) {
      assert.ok(error.message.includes(`js.${location}:column:8`), location);
      assert.ok(error.message.includes(`'${field}'`), field);
    }
    assert.doesNotMatch(error.message, /'six'/);
    return true;
  });
});

test("static analysis types ordinary collections and math without executing the body", () => {
  const code = [
    "const unique = new Set(inputs.names);",
    "const weights = new Map([['first', 2], ['last', 3]]);",
    "const scale = weights.get(inputs.mode);",
    "api.progress(0.5, 'calculating');",
    "api.log(String(Math.atan2(scale, Math.PI)));",
    "await api.sleep(10);",
    "if (inputs.extra?.blocked === true) throw new Error('blocked');",
    "for (const name of unique) { if (name.length) return {result:name}; }",
    "throw new Error('empty');",
  ].join("\n");
  const result = validateJsDocument({
    ...valid,
    dependencyRefs: [],
    document: { ...artifact, code },
  });
  assert.equal(result.callSites, 0);
  assert.deepEqual(result.verifyCallTargets, []);
});
test("JS validator attributes policy and contract errors to the source body", () => {
  for (const [key, line, code] of [
    ...[
      "debugger",
      "eval('')",
      "Function('')",
      "process.pid",
      "require('x')",
      "import('x')",
      "globalThis.x",
      "inputs.__proto__",
      "inputs['constructor']",
      "inputs[`prototype`]",
      "api[key]",
      "const other = api",
      "const method = api.call",
      "api.call()",
      "api.call(inputs.alias, {})",
      "api.call('unknown', {})",
    ].map(
      (line) =>
        [
          "code",
          line,
          line.includes("'unknown'") ? "dependency_missing" : "invalid_ir",
        ] as const,
    ),
    ["verify", "api.progress(1)", "invalid_ir"],
    ["code", "return {", "invalid_ir"],
    ["code", "return { ok: inputs.typo }", "dataflow_invalid"],
    ["code", "return {}", "dataflow_invalid"],
    ["verify", "return { ok: 'yes' }", "dataflow_invalid"],
  ] as const) {
    const document = {
      ...artifact,
      code: "return { ok: true };",
      [key]: "\n" + line + ";\nreturn { ok: true };",
    };
    assert.throws(
      () =>
        validateJsDocument({
          document,
          dependencyRefs: [],
          input: empty,
          output: { type: "object", fields: { ok: { type: "boolean" } } },
          callContracts: new Map(),
        }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === code &&
        "path" in error &&
        error.path === "js." + key + ":line:2",
      line,
    );
  }
});

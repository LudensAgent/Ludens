import assert from "node:assert/strict";
import { test } from "node:test";

// SkillKind and SkillRef are imported to verify the complete public export
// surface; they are type-only and do not influence the V cases below.
import {
  matchGameVersion,
  type GameVersion,
  type GameVersionMatch,
  type GameVersionRequirement,
  type SkillKind,
  type SkillRef,
} from "@ludensagent/capabilities/contracts";
import { validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";
import { describeSignature } from "@ludensagent/capabilities/validation/schema-description";

test("enum mismatches list values up to the diagnostic limit while signatures and missing-field hints stay compact", () => {
  const modeSchema = (values: readonly string[]) => ({
    type: "object",
    fields: { mode: { type: "string", enum: values } },
  } as const);
  const modes = modeSchema(Array.from({ length: 24 }, (_, i) => `v${i + 1}`));
  const sections = modeSchema([
    ...Array.from({ length: 32 }, (_, i) => `section_${String(i + 1).padStart(2, "0")}_alpha`),
    "section_33_omega",
  ]);
  assert.equal(describeSignature(modes), 'mode: string {"v1"|"v2"|"v3"|"v4"|"v5"|"v6"|"v7"|"v8"|"v9"|"v10"|"v11"|"v12"|"v13"|"v14"|"v15"|"v16"|"v17"|"v18"|"v19"|"v20"|"v21"|"v22"|"v23"|"v24"}');
  assert.match(describeSignature(sections), /"section_33_omega"\}$/);

  for (const [label, schema, input, message] of [
    ["invalid mode", modes, { mode: "unknown" },
      'must be one of: "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11", "v12", ' +
      '"v13", "v14", "v15", "v16", "v17", "v18", "v19", "v20", "v21", "v22", "v23", "v24"'],
    ["33 identifiers exceed 400 characters", sections, { mode: "unknown" },
      'must be one of: "section_01_alpha", "section_02_alpha", "section_03_alpha", "section_04_alpha", ' +
      '"section_05_alpha", "section_06_alpha", "section_07_alpha", "section_08_alpha", ' +
      '"section_09_alpha", "section_10_alpha", "section_11_alpha", "section_12_alpha", ' +
      '"section_13_alpha", "section_14_alpha", "section_15_alpha", "section_16_alpha", ' +
      '"section_17_alpha", "section_18_alpha", "section_19_alpha", "section_20_alpha", ' +
      '"section_21_alpha", "section_22_alpha", "section_23_alpha", "section_24_alpha", ' +
      '"section_25_alpha", "section_26_alpha", "section_27_alpha", "section_28_alpha", ' +
      '"section_29_alpha", "section_30_alpha", "section_31_alpha", "section_32_alpha", "section_33_omega"'],
    ["oversized enum message", modeSchema(["x".repeat(1100)]), { mode: "unknown" },
      `must be one of: "${"x".repeat(1004)}...`],
    ["missing mode", modes, {},
      'is required (expected {"v1"|"v2"|"v3"|"v4"|"v5"|...}); object expects {mode: {"v1"|"v2"|"v3"|"v4"|"v5"|...}}'],
  ] as const) {
    assert.throws(
      () => validateDataValue(schema, input, "input"),
      (error: unknown) => {
        assert.ok(error instanceof SkillValidationFailure, label);
        assert.equal(error.message, message, label);
        assert.deepEqual(error.diagnostic(), {
          code: "contract_mismatch", severity: "error", path: "input.mode", message,
        }, label);
        return true;
      },
      label,
    );
  }
});

interface BehaviorCase {
  readonly id: string;
  readonly requirement: GameVersionRequirement;
  readonly actual: GameVersion | undefined;
  readonly expected: GameVersionMatch;
}

// Expected values are the literal specification outcomes recorded for
// L6.0-D (V01--V14) in docs/tasks/l6-capability-system.md, not
// recomputations of the implementation logic.
const behaviorCases: readonly BehaviorCase[] = [
  {
    id: "V01 exact match",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { scheme: "fixture-build", value: "fixture-r1" },
    expected: { status: "compatible" },
  },
  {
    id: "V02 exact mismatch",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { scheme: "fixture-build", value: "fixture-r2" },
    expected: { status: "incompatible", reason: "version_mismatch" },
  },
  {
    id: "V03 non-SemVer exact match",
    requirement: { type: "exact", scheme: "fixture-build", value: "snapshot-26w12a" },
    actual: { scheme: "fixture-build", value: "snapshot-26w12a" },
    expected: { status: "compatible" },
  },
  {
    id: "V04 no version segment padding",
    requirement: { type: "exact", scheme: "fixture-semver", value: "1.2" },
    actual: { scheme: "fixture-semver", value: "1.2.0" },
    expected: { status: "incompatible", reason: "version_mismatch" },
  },
  {
    id: "V05 no case folding",
    requirement: { type: "exact", scheme: "fixture-build", value: "release-A" },
    actual: { scheme: "fixture-build", value: "release-a" },
    expected: { status: "incompatible", reason: "version_mismatch" },
  },
  {
    id: "V06a one_of matches first member",
    requirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["fixture-r1", "fixture-r2"],
    },
    actual: { scheme: "fixture-build", value: "fixture-r1" },
    expected: { status: "compatible" },
  },
  {
    id: "V06b one_of matches later member",
    requirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["fixture-r1", "fixture-r2"],
    },
    actual: { scheme: "fixture-build", value: "fixture-r2" },
    expected: { status: "compatible" },
  },
  {
    id: "V07 one_of mismatch",
    requirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["fixture-r1", "fixture-r2"],
    },
    actual: { scheme: "fixture-build", value: "fixture-r3" },
    expected: { status: "incompatible", reason: "version_mismatch" },
  },
  {
    id: "V08 actual version unavailable",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: undefined,
    expected: { status: "unknown", reason: "actual_version_unavailable" },
  },
  {
    id: "V09 scheme mismatch with equal literal value",
    requirement: { type: "exact", scheme: "fixture-build", value: "1.2" },
    actual: { scheme: "fixture-semver", value: "1.2" },
    expected: { status: "unknown", reason: "version_scheme_mismatch" },
  },
  {
    id: "V14a one_of with duplicate members matches",
    requirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["fixture-r1", "fixture-r2", "fixture-r1"],
    },
    actual: { scheme: "fixture-build", value: "fixture-r2" },
    expected: { status: "compatible" },
  },
  {
    id: "V14b one_of with duplicate members does not match",
    requirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["fixture-r1", "fixture-r2", "fixture-r1"],
    },
    actual: { scheme: "fixture-build", value: "fixture-r3" },
    expected: { status: "incompatible", reason: "version_mismatch" },
  },
];

for (const { id, requirement, actual, expected } of behaviorCases) {
  test(`${id}: returns the specified match result`, () => {
    assert.deepEqual(matchGameVersion(requirement, actual), expected);
  });
}

test("V13 frozen inputs are evaluated without modification", () => {
  const values = Object.freeze(["fixture-r1", "fixture-r2"]);
  const requirement: GameVersionRequirement = Object.freeze({
    type: "one_of",
    scheme: "fixture-build",
    values,
  });
  const actual: GameVersion = Object.freeze({
    scheme: "fixture-build",
    value: "fixture-r2",
  });

  assert.deepEqual(matchGameVersion(requirement, actual), {
    status: "compatible",
  });
  assert.deepEqual(requirement, {
    type: "one_of",
    scheme: "fixture-build",
    values: ["fixture-r1", "fixture-r2"],
  });
  assert.deepEqual(actual, { scheme: "fixture-build", value: "fixture-r2" });
});

interface InvalidCase {
  readonly id: string;
  readonly requirement: unknown;
  readonly actual: unknown;
  readonly expectedField: RegExp;
}

const invalidCases: readonly InvalidCase[] = [
  {
    id: "V10a requirement is null",
    requirement: null,
    actual: undefined,
    expectedField: /requirement/,
  },
  {
    id: "V10b requirement is an array",
    requirement: [],
    actual: undefined,
    expectedField: /requirement/,
  },
  {
    id: "V10c requirement is a string",
    requirement: "exact",
    actual: undefined,
    expectedField: /requirement/,
  },
  {
    id: "V10c2 requirement is a function",
    requirement: () => "exact",
    actual: undefined,
    expectedField: /requirement/,
  },
  {
    id: "V10d requirement.scheme is empty",
    requirement: { type: "exact", scheme: "", value: "fixture-r1" },
    actual: undefined,
    expectedField: /requirement\.scheme/,
  },
  {
    id: "V10e requirement.scheme is not a string",
    requirement: { type: "exact", scheme: 7, value: "fixture-r1" },
    actual: undefined,
    expectedField: /requirement\.scheme/,
  },
  {
    id: "V10f exact requirement.value is empty",
    requirement: { type: "exact", scheme: "fixture-build", value: "" },
    actual: undefined,
    expectedField: /requirement\.value/,
  },
  {
    id: "V10g exact requirement.value is not a string",
    requirement: { type: "exact", scheme: "fixture-build", value: 1 },
    actual: undefined,
    expectedField: /requirement\.value/,
  },
  {
    id: "V10h one_of requirement.values is empty",
    requirement: { type: "one_of", scheme: "fixture-build", values: [] },
    actual: undefined,
    expectedField: /requirement\.values/,
  },
  {
    id: "V10i one_of requirement.values is not an array",
    requirement: { type: "one_of", scheme: "fixture-build", values: "fixture-r1" },
    actual: undefined,
    expectedField: /requirement\.values/,
  },
  {
    id: "V10j one_of requirement.values contains a non-string",
    requirement: { type: "one_of", scheme: "fixture-build", values: ["fixture-r1", 2] },
    actual: undefined,
    expectedField: /requirement\.values/,
  },
  {
    id: "V10k one_of requirement.values contains an empty string",
    requirement: { type: "one_of", scheme: "fixture-build", values: ["fixture-r1", ""] },
    actual: undefined,
    expectedField: /requirement\.values/,
  },
  {
    id: "V10l actual is null",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: null,
    expectedField: /actual/,
  },
  {
    id: "V10m actual is an array",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: [],
    expectedField: /actual/,
  },
  {
    id: "V10n actual.scheme is empty",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { scheme: "", value: "fixture-r1" },
    expectedField: /actual\.scheme/,
  },
  {
    id: "V10o actual.value is empty",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { scheme: "fixture-build", value: "" },
    expectedField: /actual\.value/,
  },
  {
    id: "V10p actual.scheme is not a string",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { scheme: 7, value: "fixture-r1" },
    expectedField: /actual\.scheme/,
  },
  {
    id: "V10q actual.value is not a string",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { scheme: "fixture-build", value: 1 },
    expectedField: /actual\.value/,
  },
  {
    id: "V10r actual is a function",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: () => "fixture-r1",
    expectedField: /actual/,
  },
  {
    id: "V10s actual is missing scheme",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { value: "fixture-r1" },
    expectedField: /actual\.scheme/,
  },
  {
    id: "V10t actual is missing value",
    requirement: { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
    actual: { scheme: "fixture-build" },
    expectedField: /actual\.value/,
  },
  {
    id: "V11 unsupported type range",
    requirement: { type: "range", scheme: "fixture-build", range: "^1.2.0" },
    actual: { scheme: "fixture-build", value: "1.2.0" },
    expectedField: /requirement\.type/,
  },
  {
    id: "V12 invalid requirement with missing actual",
    requirement: { type: "exact", scheme: "", value: "fixture-r1" },
    actual: undefined,
    expectedField: /requirement\.scheme/,
  },
];

const callWithUntrustedInput = (requirement: unknown, actual: unknown) =>
  matchGameVersion(
    requirement as GameVersionRequirement,
    actual as GameVersion | undefined,
  );

for (const { id, requirement, actual, expectedField } of invalidCases) {
  test(`${id}: throws TypeError identifying the invalid field`, () => {
    assert.throws(
      () => callWithUntrustedInput(requirement, actual),
      (error: unknown) => {
        assert.ok(error instanceof TypeError, `${id}: expected TypeError`);
        assert.match(error.message, expectedField, `${id}: field path`);
        return true;
      },
      id,
    );
  });
}

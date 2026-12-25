/**
 * Trusted contract lookup and typed data-schema checks.
 *
 * Contract definitions are injected by the composition layer. They are not
 * copied into Skills or hardcoded here. All schemas are validated before use
 * so a malformed trusted contract fails closed as unavailable.
 */

import type { ContractRef } from "@ludensagent/capabilities/registry/types";
import type {
  SkillCondition,
  SkillValueExpression,
} from "@ludensagent/capabilities/ir/types";
import {
  SkillValidationFailure,
  failure,
} from "@ludensagent/capabilities/validation/diagnostics";
import { deepFreeze } from "@ludensagent/capabilities/registry/identity";

/**
 * Semantic facts the closed structure cannot express. All fields are
 * optional; a contract without them keeps its previous meaning. They are
 * enforced by the same validator that reads the structure, so the Agent and
 * the execution path never see two different legality rules.
 */
export interface SkillScalarConstraints {
  /** Allowed primitive values, in a stable display order. */
  readonly enum?: readonly (string | number | boolean | null)[];
  /** The value must be a mathematical integer. Number fields only. */
  readonly integer?: boolean;
  /** Inclusive lower bound. Number fields only. */
  readonly minimum?: number;
  /** Inclusive upper bound. Number fields only. */
  readonly maximum?: number;
  /** Unit label such as `rad`, `block`, or `ms`. Number fields only. */
  readonly unit?: string;
  /** Short factual note; never guidance or a next step. */
  readonly description?: string;
}

export type SkillScalarSchema = SkillScalarConstraints & {
  readonly type: "string" | "number" | "boolean" | "null";
};

export type SkillDataSchema =
  | SkillScalarSchema
  | {
      readonly type: "array";
      readonly items: SkillDataSchema;
      readonly maxItems?: number;
      readonly description?: string;
    }
  | {
      readonly type: "object";
      readonly fields: Readonly<Record<string, SkillDataSchema>>;
      readonly optional?: readonly string[];
      /** Field groups of which at least one field in each group must be present. */
      readonly requiredAnyOf?: readonly (readonly string[])[];
      readonly additional?: boolean;
      readonly description?: string;
    };

export interface ContractDefinition {
  readonly ref: ContractRef;
  readonly input: SkillDataSchema;
  readonly output: SkillDataSchema;
  /**
   * Optional semantic constraints supplied by the trusted adapter for
   * top-level input fields. The closed structural schema cannot express an
   * enum, unit, range or integer requirement; these are facts the adapter
   * enforces. They are projected next to the structure and never replace the
   * Adapter's own validation.
   */
  readonly inputConstraints?: Readonly<Record<string, string>>;
}

export interface ContractResolver {
  resolve(ref: ContractRef): Promise<ContractDefinition | null>;
}

const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_FIELDS = 128;
const MAX_ENUM_VALUES = 64;
const MAX_SCHEMA_DESCRIPTION_CHARS = 200;
const MAX_SCHEMA_UNIT_CHARS = 64;
const MAX_INPUT_CONSTRAINTS = 32;
const MAX_INPUT_CONSTRAINT_FIELD_CHARS = 128;
const MAX_INPUT_CONSTRAINT_TEXT_CHARS = 300;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw failure("validation_unavailable", path, "must be an object");
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw failure("validation_unavailable", `${path}.${key}`, "is not a supported key");
    }
  }
  return value;
}

function assertKnownKeys(
  object: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(object).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw failure(
      "validation_unavailable",
      `${path}.${unknown}`,
      "is not a supported contract field",
    );
  }
}

function readDescription(
  object: Record<string, unknown>,
  path: string,
): { readonly description?: string } {
  const description = object.description;
  if (description === undefined) {
    return {};
  }
  if (
    typeof description !== "string" ||
    description.trim().length === 0 ||
    description.length > MAX_SCHEMA_DESCRIPTION_CHARS
  ) {
    throw failure(
      "validation_unavailable",
      `${path}.description`,
      "must be a bounded non-empty string",
    );
  }
  return { description };
}

function valueMatchesType(
  value: unknown,
  type: "string" | "number" | "boolean" | "null",
): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
  }
}

function readScalarConstraints(
  object: Record<string, unknown>,
  type: "string" | "number" | "boolean" | "null",
  path: string,
): SkillScalarConstraints {
  const description = readDescription(object, path);
  const enumValues = object.enum;
  let parsedEnum: readonly (string | number | boolean | null)[] | undefined;
  if (enumValues !== undefined) {
    if (
      !Array.isArray(enumValues) ||
      enumValues.length === 0 ||
      enumValues.length > MAX_ENUM_VALUES
    ) {
      throw failure(
        "validation_unavailable",
        `${path}.enum`,
        `must be a non-empty array of at most ${MAX_ENUM_VALUES} values`,
      );
    }
    const seen = new Set<string>();
    for (const [index, candidate] of enumValues.entries()) {
      if (!valueMatchesType(candidate, type)) {
        throw failure(
          "validation_unavailable",
          `${path}.enum[${index}]`,
          `must match type ${type}`,
        );
      }
      const key = `${typeof candidate}:${String(candidate)}`;
      if (seen.has(key)) {
        throw failure(
          "validation_unavailable",
          `${path}.enum[${index}]`,
          "must not repeat a value",
        );
      }
      seen.add(key);
    }
    parsedEnum = [...enumValues] as (string | number | boolean | null)[];
  }

  if (type !== "number") {
    if (
      object.integer !== undefined ||
      object.minimum !== undefined ||
      object.maximum !== undefined ||
      object.unit !== undefined
    ) {
      throw failure(
        "validation_unavailable",
        path,
        "integer, minimum, maximum and unit are only supported for number fields",
      );
    }
    return {
      ...description,
      ...(parsedEnum === undefined ? {} : { enum: parsedEnum }),
    };
  }

  if (object.integer !== undefined && typeof object.integer !== "boolean") {
    throw failure(
      "validation_unavailable",
      `${path}.integer`,
      "must be a boolean",
    );
  }
  const minimum = object.minimum;
  if (
    minimum !== undefined &&
    (typeof minimum !== "number" || !Number.isFinite(minimum))
  ) {
    throw failure(
      "validation_unavailable",
      `${path}.minimum`,
      "must be a finite number",
    );
  }
  const maximum = object.maximum;
  if (
    maximum !== undefined &&
    (typeof maximum !== "number" || !Number.isFinite(maximum))
  ) {
    throw failure(
      "validation_unavailable",
      `${path}.maximum`,
      "must be a finite number",
    );
  }
  if (
    minimum !== undefined &&
    maximum !== undefined &&
    minimum > maximum
  ) {
    throw failure(
      "validation_unavailable",
      `${path}.minimum`,
      "must not exceed maximum",
    );
  }
  const unit = object.unit;
  if (
    unit !== undefined &&
    (typeof unit !== "string" ||
      unit.trim().length === 0 ||
      unit.length > MAX_SCHEMA_UNIT_CHARS)
  ) {
    throw failure(
      "validation_unavailable",
      `${path}.unit`,
      "must be a bounded non-empty string",
    );
  }
  if (
    object.integer === true &&
    parsedEnum !== undefined &&
    parsedEnum.some((value) => !Number.isInteger(value))
  ) {
    throw failure(
      "validation_unavailable",
      `${path}.enum`,
      "integer fields require integer enum values",
    );
  }
  return {
    ...description,
    ...(parsedEnum === undefined ? {} : { enum: parsedEnum }),
    ...(object.integer === true ? { integer: true } : {}),
    ...(minimum === undefined ? {} : { minimum }),
    ...(maximum === undefined ? {} : { maximum }),
    ...(unit === undefined ? {} : { unit }),
  };
}

function readDataSchema(
  value: unknown,
  path: string,
  depth: number,
): SkillDataSchema {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw failure("validation_unavailable", path, "contract schema is too deep");
  }
  const object = readRecord(value, path);
  const type = object.type;
  if (
    type === "string" ||
    type === "number" ||
    type === "boolean" ||
    type === "null"
  ) {
    assertKnownKeys(
      object,
      [
        "type",
        "enum",
        "integer",
        "minimum",
        "maximum",
        "unit",
        "description",
      ],
      path,
    );
    return { type, ...readScalarConstraints(object, type, path) };
  }
  if (type === "array") {
    assertKnownKeys(object, ["type", "items", "maxItems", "description"], path);
    const maxItems = object.maxItems;
    if (
      maxItems !== undefined &&
      (typeof maxItems !== "number" ||
        !Number.isInteger(maxItems) ||
        maxItems < 1)
    ) {
      throw failure(
        "validation_unavailable",
        `${path}.maxItems`,
        "must be a positive integer",
      );
    }
    return {
      type: "array",
      items: readDataSchema(object.items, `${path}.items`, depth + 1),
      ...(maxItems === undefined ? {} : { maxItems }),
      ...readDescription(object, path),
    };
  }
  if (type === "object") {
    assertKnownKeys(
      object,
      ["type", "fields", "optional", "requiredAnyOf", "additional", "description"],
      path,
    );
    const fields = readRecord(object.fields, `${path}.fields`);
    const fieldKeys = Object.keys(fields);
    if (fieldKeys.length > MAX_SCHEMA_FIELDS) {
      throw failure("validation_unavailable", `${path}.fields`, "has too many fields");
    }
    const parsedFields: Record<string, SkillDataSchema> = Object.create(null);
    for (const key of fieldKeys) {
      parsedFields[key] = readDataSchema(
        fields[key],
        `${path}.fields.${key}`,
        depth + 1,
      );
    }
    let optional: readonly string[] | undefined;
    if (object.optional !== undefined) {
      if (
        !Array.isArray(object.optional) ||
        !object.optional.every((entry) => typeof entry === "string")
      ) {
        throw failure(
          "validation_unavailable",
          `${path}.optional`,
          "must be a string array",
        );
      }
      optional = [...new Set(object.optional as string[])];
      for (const name of optional) {
        if (parsedFields[name] === undefined) {
          throw failure(
            "validation_unavailable",
            `${path}.optional`,
            `names unknown field ${name}`,
          );
        }
      }
    }
    let requiredAnyOf: readonly (readonly string[])[] | undefined;
    if (object.requiredAnyOf !== undefined) {
      if (
        !Array.isArray(object.requiredAnyOf) ||
        object.requiredAnyOf.length === 0 ||
        object.requiredAnyOf.length > 16
      ) {
        throw failure(
          "validation_unavailable",
          `${path}.requiredAnyOf`,
          "must be a non-empty array of at most 16 field groups",
        );
      }
      const parsedGroups: (readonly string[])[] = [];
      for (const [groupIndex, rawGroup] of object.requiredAnyOf.entries()) {
        if (
          !Array.isArray(rawGroup) ||
          rawGroup.length < 2 ||
          !rawGroup.every((entry) => typeof entry === "string")
        ) {
          throw failure(
            "validation_unavailable",
            `${path}.requiredAnyOf[${groupIndex}]`,
            "must be an array of at least 2 field names",
          );
        }
        const uniqueGroup = [...new Set(rawGroup as string[])];
        if (uniqueGroup.length !== rawGroup.length) {
          throw failure(
            "validation_unavailable",
            `${path}.requiredAnyOf[${groupIndex}]`,
            "must not repeat a field name",
          );
        }
        for (const name of uniqueGroup) {
          if (parsedFields[name] === undefined) {
            throw failure(
              "validation_unavailable",
              `${path}.requiredAnyOf[${groupIndex}]`,
              `names unknown field ${name}`,
            );
          }
        }
        parsedGroups.push(uniqueGroup);
      }
      requiredAnyOf = parsedGroups;
    }
    if (
      object.additional !== undefined &&
      typeof object.additional !== "boolean"
    ) {
      throw failure(
        "validation_unavailable",
        `${path}.additional`,
        "must be a boolean",
      );
    }
    return {
      type: "object",
      fields: parsedFields,
      ...(optional === undefined ? {} : { optional }),
      ...(requiredAnyOf === undefined ? {} : { requiredAnyOf }),
      ...(object.additional === undefined
        ? {}
        : { additional: object.additional as boolean }),
      ...readDescription(object, path),
    };
  }
  throw failure(
    "validation_unavailable",
    `${path}.type`,
    "is not a supported data schema",
  );
}

/**
 * Parse and validate an inline `SkillDataSchema` declared by a derived Skill
 * IR document, reclassifying schema errors as `invalid_ir`.
 */
export function readSkillDataSchema(
  value: unknown,
  path: string,
): SkillDataSchema {
  try {
    return readDataSchema(value, path, 0);
  } catch (error) {
    if (error instanceof SkillValidationFailure) {
      throw failure("invalid_ir", error.path, error.message);
    }
    throw error;
  }
}

/**
 * Read optional adapter-supplied semantic constraints. Every named field must
 * exist in the structural input schema, so a constraint can never describe a
 * field the caller cannot pass.
 */
function readInputConstraints(
  value: unknown,
  input: SkillDataSchema,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (input.type !== "object") {
    throw failure(
      "validation_unavailable",
      "contract.inputConstraints",
      "requires an object input schema",
    );
  }
  const object = readRecord(value, "contract.inputConstraints");
  const keys = Object.keys(object);
  if (keys.length > MAX_INPUT_CONSTRAINTS) {
    throw failure(
      "validation_unavailable",
      "contract.inputConstraints",
      "has too many fields",
    );
  }
  const constraints: Record<string, string> = Object.create(null);
  for (const key of keys) {
    if (
      key.length === 0 ||
      key.length > MAX_INPUT_CONSTRAINT_FIELD_CHARS
    ) {
      throw failure(
        "validation_unavailable",
        `contract.inputConstraints.${key}`,
        "field name is empty or too long",
      );
    }
    if (input.fields[key] === undefined) {
      throw failure(
        "validation_unavailable",
        `contract.inputConstraints.${key}`,
        "names a field that is not in the input schema",
      );
    }
    const text = object[key];
    if (
      typeof text !== "string" ||
      text.trim().length === 0 ||
      text.length > MAX_INPUT_CONSTRAINT_TEXT_CHARS
    ) {
      throw failure(
        "validation_unavailable",
        `contract.inputConstraints.${key}`,
        "must be a bounded non-empty string",
      );
    }
    constraints[key] = text;
  }
  return constraints;
}

/**
 * Validate a resolver-returned definition against the requested exact ref.
 * Malformed or mismatched trusted contracts are unavailable, not "valid".
 */
export function readContractDefinition(
  value: unknown,
  expected: ContractRef,
): ContractDefinition {
  const object = readRecord(value, "contract");
  assertKnownKeys(
    object,
    ["ref", "input", "output", "inputConstraints"],
    "contract",
  );
  const refObject = readRecord(object.ref, "contract.ref");
  assertKnownKeys(refObject, ["id", "version"], "contract.ref");
  if (
    refObject.id !== expected.id ||
    refObject.version !== expected.version
  ) {
    throw failure(
      "validation_unavailable",
      "contract.ref",
      "resolved contract does not match the requested exact ref",
    );
  }
  const input = readDataSchema(object.input, "contract.input", 0);
  const inputConstraints = readInputConstraints(
    object.inputConstraints,
    input,
  );
  return deepFreeze({
    ref: { id: expected.id, version: expected.version },
    input,
    output: readDataSchema(object.output, "contract.output", 0),
    ...(inputConstraints === undefined ? {} : { inputConstraints }),
  });
}

export function dataSchemaAtPath(
  schema: SkillDataSchema,
  path: readonly string[],
): SkillDataSchema | undefined {
  let current: SkillDataSchema = schema;
  for (const segment of path) {
    if (current.type !== "object") {
      return undefined;
    }
    const next = current.fields[segment];
    if (next === undefined) {
      return undefined;
    }
    current = next;
  }
  return current;
}

export function isOptionalField(
  schema: Extract<SkillDataSchema, { type: "object" }>,
  name: string,
): boolean {
  return schema.optional?.includes(name) === true;
}

/**
 * Stable, unambiguous rendering of enum values. JSON encoding keeps strings
 * that contain separators distinct; callers may cap the displayed count.
 */
export function formatEnumValues(
  values: readonly (string | number | boolean | null)[],
  maxValues: number,
): string {
  const shown = values.slice(0, maxValues).map((value) => JSON.stringify(value));
  return values.length > maxValues
    ? `${shown.join(", ")}, ...`
    : shown.join(", ");
}

function validateScalarConstraints(
  schema: SkillScalarSchema,
  value: unknown,
  path: string,
): void {
  if (
    schema.enum !== undefined &&
    !schema.enum.some((candidate) => Object.is(candidate, value))
  ) {
    throw failure(
      "contract_mismatch",
      path,
      `must be one of: ${formatEnumValues(schema.enum, MAX_ENUM_VALUES)}`,
    );
  }
  if (schema.type !== "number") {
    return;
  }
  if (
    schema.integer === true &&
    !Number.isInteger(value as number)
  ) {
    throw failure("contract_mismatch", path, "must be an integer");
  }
  if (
    schema.minimum !== undefined &&
    (value as number) < schema.minimum
  ) {
    throw failure(
      "contract_mismatch",
      path,
      `must be at least ${schema.minimum}`,
    );
  }
  if (
    schema.maximum !== undefined &&
    (value as number) > schema.maximum
  ) {
    throw failure(
      "contract_mismatch",
      path,
      `must be at most ${schema.maximum}`,
    );
  }
}

const MAX_HINT_ENUM_VALUES = 5;
const MAX_HINT_OBJECT_FIELDS = 6;
const MAX_HINT_ARRAY_DEPTH = 8;

function compactSchemaHint(
  schema: SkillDataSchema,
  objectDepth = 0,
  arrayDepth = 0,
): string {
  switch (schema.type) {
    case "array":
      return arrayDepth >= MAX_HINT_ARRAY_DEPTH
        ? "array<...>"
        : `array<${compactSchemaHint(schema.items, objectDepth, arrayDepth + 1)}>`;
    case "object": {
      if (objectDepth >= 1) {
        return "object";
      }
      const entries = Object.entries(schema.fields);
      if (entries.length === 0) {
        return "{}";
      }
      const shown = entries
        .slice(0, MAX_HINT_OBJECT_FIELDS)
        .map(
          ([fieldName, fieldSchema]) =>
            `${fieldName}${isOptionalField(schema, fieldName) ? "?" : ""}: ${compactSchemaHint(
              fieldSchema,
              objectDepth + 1,
              arrayDepth,
            )}`,
        );
      if (entries.length > MAX_HINT_OBJECT_FIELDS) {
        shown.push("...");
      }
      return `{${shown.join(", ")}}`;
    }
    default: {
      const base =
        schema.type === "number" && schema.integer === true
          ? "int"
          : schema.type;
      if (schema.enum === undefined || schema.enum.length === 0) {
        return base;
      }
      const shown = schema.enum
        .slice(0, MAX_HINT_ENUM_VALUES)
        .map((item) => JSON.stringify(item))
        .join("|");
      const more = schema.enum.length > MAX_HINT_ENUM_VALUES ? "|..." : "";
      return `{${shown}${more}}`;
    }
  }
}

/** Validate one concrete invocation value against a contract schema. */
export function validateDataValue(
  schema: SkillDataSchema,
  value: unknown,
  path: string,
): void {
  switch (schema.type) {
    case "null":
      if (value !== null) {
        throw failure("contract_mismatch", path, "must be null");
      }
      validateScalarConstraints(schema, value, path);
      return;
    case "string":
      if (typeof value !== "string") {
        throw failure("contract_mismatch", path, "must be a string");
      }
      validateScalarConstraints(schema, value, path);
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw failure("contract_mismatch", path, "must be a finite number");
      }
      validateScalarConstraints(schema, value, path);
      return;
    case "boolean":
      if (typeof value !== "boolean") {
        throw failure("contract_mismatch", path, "must be a boolean");
      }
      validateScalarConstraints(schema, value, path);
      return;
    case "array": {
      if (!Array.isArray(value)) {
        throw failure(
          "contract_mismatch",
          path,
          `must be an array (expected ${compactSchemaHint(schema)})`,
        );
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        throw failure(
          "contract_mismatch",
          path,
          `must contain at most ${schema.maxItems} items`,
        );
      }
      value.forEach((item, index) =>
        validateDataValue(schema.items, item, `${path}[${index}]`),
      );
      return;
    }
    case "object": {
      if (!isRecord(value)) {
        throw failure(
          "contract_mismatch",
          path,
          `must be an object (expected ${compactSchemaHint(schema)})`,
        );
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw failure("contract_mismatch", path, "must be a plain object");
      }
      const allowed = new Set(Object.keys(schema.fields));
      for (const key of Object.keys(value)) {
        if (DANGEROUS_KEYS.has(key)) {
          throw failure("contract_mismatch", `${path}.${key}`, "is not allowed");
        }
        if (!allowed.has(key) && schema.additional !== true) {
          const hint =
            allowed.size > 0
              ? ` (allowed fields: ${[...allowed].join(", ")})`
              : "";
          const nested = value[key];
          const unwrappedHint =
            isRecord(nested) &&
            Object.keys(nested).some((nestedKey) => allowed.has(nestedKey))
              ? `; pass those fields directly on ${path} without wrapping in "${key}"`
              : allowed.size > 0
                ? `; expected ${compactSchemaHint(schema)}`
                : "";
          throw failure(
            "contract_mismatch",
            `${path}.${key}`,
            `is not a contract field${hint}${unwrappedHint}`,
          );
        }
      }
      for (const [name, fieldSchema] of Object.entries(schema.fields)) {
        const present = Object.hasOwn(value, name);
        if (!present) {
          if (!isOptionalField(schema, name)) {
            const missingRequired = Object.keys(schema.fields).filter(
              (fieldName) =>
                !Object.hasOwn(value, fieldName) &&
                !isOptionalField(schema, fieldName),
            );
            const objectHint = compactSchemaHint(schema);
            const message =
              missingRequired.length > 1
                ? `is required (missing required fields: ${missingRequired.join(", ")}; expected ${objectHint})`
                : `is required (expected ${compactSchemaHint(fieldSchema)}); object expects ${objectHint}`;
            throw failure("contract_mismatch", `${path}.${name}`, message);
          }
          continue;
        }
        validateDataValue(fieldSchema, value[name], `${path}.${name}`);
      }
      for (const group of schema.requiredAnyOf ?? []) {
        if (!group.some((fieldName) => Object.hasOwn(value, fieldName))) {
          throw failure(
            "contract_mismatch",
            path,
            `must provide at least one of: ${group.join(", ")} (expected ${compactSchemaHint(schema)})`,
          );
        }
      }
      return;
    }
  }
}

function numericEnumBound(
  schema: SkillScalarSchema,
  bound: "minimum" | "maximum",
): number | undefined {
  if (schema.enum === undefined) {
    return undefined;
  }
  const values = schema.enum.filter(
    (value): value is number => typeof value === "number",
  );
  if (values.length === 0) {
    return undefined;
  }
  return bound === "minimum" ? Math.min(...values) : Math.max(...values);
}

/**
 * A scalar value is assignable only when every constraint the expected
 * contract enforces is provable from the actual schema. An unconstrained
 * actual value cannot stand in for a constrained expected value.
 */
function assertScalarAssignable(
  actual: SkillScalarSchema,
  expected: SkillScalarSchema,
  path: string,
): void {
  if (expected.enum !== undefined) {
    if (actual.enum === undefined) {
      throw failure(
        "contract_mismatch",
        path,
        "is not provably one of the allowed values",
      );
    }
    for (const value of actual.enum) {
      if (!expected.enum.some((candidate) => Object.is(candidate, value))) {
        throw failure(
          "contract_mismatch",
          path,
          "may take a value outside the allowed set",
        );
      }
    }
  }
  if (expected.integer === true) {
    const provablyInteger =
      actual.integer === true ||
      (actual.enum !== undefined &&
        actual.enum.every(
          (value) =>
            typeof value === "number" && Number.isInteger(value),
        ));
    if (!provablyInteger) {
      throw failure("contract_mismatch", path, "is not provably an integer");
    }
  }
  if (expected.minimum !== undefined) {
    const actualMinimum =
      actual.minimum ?? numericEnumBound(actual, "minimum");
    if (actualMinimum === undefined || actualMinimum < expected.minimum) {
      throw failure(
        "contract_mismatch",
        path,
        `may be below the minimum ${expected.minimum}`,
      );
    }
  }
  if (expected.maximum !== undefined) {
    const actualMaximum =
      actual.maximum ?? numericEnumBound(actual, "maximum");
    if (actualMaximum === undefined || actualMaximum > expected.maximum) {
      throw failure(
        "contract_mismatch",
        path,
        `may exceed the maximum ${expected.maximum}`,
      );
    }
  }
  if (expected.unit !== undefined && actual.unit !== expected.unit) {
    throw failure(
      "contract_mismatch",
      path,
      actual.unit === undefined
        ? `does not prove the expected unit ${expected.unit}`
        : `unit ${actual.unit} does not match ${expected.unit}`,
    );
  }
}

/** Require every value in a schema to be accepted by the expected schema. */
export function assertSchemaAssignable(
  actual: SkillDataSchema,
  expected: SkillDataSchema,
  path: string,
): void {
  if (actual.type !== expected.type) {
    throw failure(
      "contract_mismatch",
      path,
      `expected ${expected.type}, received ${actual.type}`,
    );
  }
  if (expected.type === "array" && actual.type === "array") {
    // A bounded expected array is only satisfied if the actual values are
    // provably bounded; an unbounded actual is not a subtype.
    if (
      expected.maxItems !== undefined &&
      (actual.maxItems === undefined || actual.maxItems > expected.maxItems)
    ) {
      throw failure(
        "contract_mismatch",
        path,
        `array is not provably bounded by ${expected.maxItems} items`,
      );
    }
    assertSchemaAssignable(actual.items, expected.items, `${path}[]`);
    return;
  }
  if (expected.type === "object" && actual.type === "object") {
    const actualFields = actual.fields;
    const allowed = new Set(Object.keys(expected.fields));
    if (actual.additional === true && expected.additional !== true) {
      throw failure(
        "contract_mismatch",
        path,
        "open object may contain fields outside the closed expected contract",
      );
    }
    for (const key of Object.keys(actualFields)) {
      if (!allowed.has(key) && expected.additional !== true) {
        const hint =
          allowed.size > 0
            ? ` (allowed fields: ${[...allowed].join(", ")})`
            : "";
        throw failure(
          "contract_mismatch",
          `${path}.${key}`,
          `is not a contract field${hint}`,
        );
      }
    }
    for (const [name, fieldSchema] of Object.entries(expected.fields)) {
      const actualField = actualFields[name];
      const expectedOptional = isOptionalField(expected, name);
      if (actualField === undefined) {
        if (!expectedOptional) {
          throw failure("contract_mismatch", `${path}.${name}`, "is required");
        }
        continue;
      }
      if (!expectedOptional && isOptionalField(actual, name)) {
        throw failure(
          "contract_mismatch",
          `${path}.${name}`,
          "is optional in the actual shape but required by the contract",
        );
      }
      assertSchemaAssignable(actualField, fieldSchema, `${path}.${name}`);
    }
    for (const group of expected.requiredAnyOf ?? []) {
      const guaranteedByRequiredField = group.some(
        (fieldName) =>
          actualFields[fieldName] !== undefined &&
          !isOptionalField(actual, fieldName),
      );
      const guaranteedByGroup = (actual.requiredAnyOf ?? []).some(
        (actualGroup) =>
          actualGroup.every((fieldName) => group.includes(fieldName)),
      );
      if (!guaranteedByRequiredField && !guaranteedByGroup) {
        throw failure(
          "contract_mismatch",
          path,
          `must guarantee at least one of: ${group.join(", ")}`,
        );
      }
    }
    return;
  }
  assertScalarAssignable(
    actual as SkillScalarSchema,
    expected as SkillScalarSchema,
    path,
  );
}

export interface DataFlowScope {
  readonly input: SkillDataSchema;
  readonly item: SkillDataSchema | null;
  readonly calls: ReadonlyMap<string, SkillDataSchema>;
}

/** Derive the static type of one value expression or fail the data flow. */
export function expressionSchema(
  expression: SkillValueExpression,
  scope: DataFlowScope,
  path: string,
): SkillDataSchema {
  switch (expression.type) {
    case "literal": {
      const value = expression.value;
      if (value === null) {
        return { type: "null", enum: [null] };
      }
      if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          throw failure("dataflow_invalid", path, "literal number must be finite");
        }
        // A literal proves its own enum, integrality and exact bounds, so a
        // constrained target contract can accept it.
        return {
          type: "number",
          enum: [value],
          minimum: value,
          maximum: value,
          ...(Number.isInteger(value) ? { integer: true } : {}),
        };
      }
      return {
        type: typeof value,
        enum: [value],
      } as SkillDataSchema;
    }
    case "ref": {
      if (expression.source === "input") {
        const found = dataSchemaAtPath(scope.input, expression.path);
        if (found === undefined) {
          throw failure("dataflow_invalid", path, "input path does not exist");
        }
        return found;
      }
      if (expression.source === "item") {
        if (scope.item === null) {
          throw failure(
            "dataflow_invalid",
            path,
            "item reference is only valid inside a foreach body",
          );
        }
        const found = dataSchemaAtPath(scope.item, expression.path);
        if (found === undefined) {
          throw failure("dataflow_invalid", path, "item path does not exist");
        }
        return found;
      }
      const output = scope.calls.get(expression.callId);
      if (output === undefined) {
        throw failure(
          "dataflow_invalid",
          path,
          "call output is not available before the call completes",
        );
      }
      const found = dataSchemaAtPath(output, expression.path);
      if (found === undefined) {
        throw failure("dataflow_invalid", path, "call output path does not exist");
      }
      return found;
    }
    case "object": {
      const fields: Record<string, SkillDataSchema> = Object.create(null);
      for (const [key, field] of Object.entries(expression.fields)) {
        fields[key] = expressionSchema(field, scope, `${path}.${key}`);
      }
      return { type: "object", fields };
    }
    case "array": {
      const first = expressionSchema(expression.items[0], scope, `${path}[0]`);
      expression.items.slice(1).forEach((item, index) => {
        assertSchemaAssignable(
          expressionSchema(item, scope, `${path}[${index + 1}]`),
          first,
          `${path}[${index + 1}]`,
        );
      });
      return {
        type: "array",
        items: first,
        maxItems: expression.items.length,
      };
    }
  }
}

function validateExpressionAgainstSchema(
  expression: SkillValueExpression,
  expected: SkillDataSchema,
  scope: DataFlowScope,
  path: string,
): void {
  if (expression.type === "literal") {
    const inferred = expressionSchema(expression, scope, path);
    // JSON numeric literals cannot carry unit annotations; interpret them in
    // the target contract field's declared unit while still enforcing type,
    // enum, integer, and range constraints. `$from`/`input`/`item` references
    // never inherit a target unit and must still prove unit compatibility.
    const actual =
      typeof expression.value === "number" &&
      inferred.type === "number" &&
      expected.type === "number" &&
      expected.unit !== undefined
        ? { ...inferred, unit: expected.unit }
        : inferred;
    assertSchemaAssignable(actual, expected, path);
    return;
  }
  if (expression.type === "object" && expected.type === "object") {
    validateExpressionRecord(expression.fields, expected, scope, path);
    return;
  }
  if (expression.type === "array" && expected.type === "array") {
    if (
      expected.maxItems !== undefined &&
      expression.items.length > expected.maxItems
    ) {
      throw failure(
        "contract_mismatch",
        path,
        `array is not provably bounded by ${expected.maxItems} items`,
      );
    }
    expression.items.forEach((item, index) => {
      validateExpressionAgainstSchema(
        item,
        expected.items,
        scope,
        `${path}[${index}]`,
      );
    });
    return;
  }
  assertSchemaAssignable(
    expressionSchema(expression, scope, path),
    expected,
    path,
  );
}

/**
 * Validate an expression record (call inputs or root outputs) against one
 * object schema. Extra fields are rejected unless the contract allows them.
 */
export function validateExpressionRecord(
  expressions: Readonly<Record<string, SkillValueExpression>>,
  expected: SkillDataSchema,
  scope: DataFlowScope,
  path: string,
): void {
  if (expected.type !== "object") {
    throw failure("contract_mismatch", path, "contract schema must be an object");
  }
  const allowed = new Set(Object.keys(expected.fields));
  for (const [key, expression] of Object.entries(expressions)) {
    if (!allowed.has(key)) {
      if (expected.additional !== true) {
        const hint =
          allowed.size > 0
            ? ` (allowed fields: ${[...allowed].join(", ")})`
            : "";
        throw failure(
          "contract_mismatch",
          `${path}.${key}`,
          `is not a contract field${hint}`,
        );
      }
      // Extra fields are allowed by the contract, but their references must
      // still be reachable and in scope.
      expressionSchema(expression, scope, `${path}.${key}`);
    }
  }
  for (const [name, fieldSchema] of Object.entries(expected.fields)) {
    const expression = expressions[name];
    if (expression === undefined) {
      if (!isOptionalField(expected, name)) {
        throw failure("contract_mismatch", `${path}.${name}`, "is required");
      }
      continue;
    }
    validateExpressionAgainstSchema(
      expression,
      fieldSchema,
      scope,
      `${path}.${name}`,
    );
  }
  for (const group of expected.requiredAnyOf ?? []) {
    if (!group.some((fieldName) => expressions[fieldName] !== undefined)) {
      throw failure(
        "contract_mismatch",
        path,
        `must provide at least one of: ${group.join(", ")}`,
      );
    }
  }
}

export function validateCondition(
  condition: SkillCondition,
  scope: DataFlowScope,
  path: string,
): void {
  switch (condition.op) {
    case "compare": {
      const left = expressionSchema(condition.left, scope, `${path}.left`);
      const right = expressionSchema(condition.right, scope, `${path}.right`);
      if (condition.cmp === "lt" || condition.cmp === "lte" || condition.cmp === "gt" || condition.cmp === "gte") {
        if (left.type !== "number" || right.type !== "number") {
          throw failure(
            "dataflow_invalid",
            path,
            `${condition.cmp} requires number operands`,
          );
        }
        return;
      }
      if (left.type !== right.type) {
        throw failure(
          "dataflow_invalid",
          path,
          "comparison operands must have the same type",
        );
      }
      if (
        left.type === "object" ||
        left.type === "array" ||
        right.type === "object" ||
        right.type === "array"
      ) {
        throw failure(
          "dataflow_invalid",
          path,
          "eq/neq only support primitive values",
        );
      }
      return;
    }
    case "exists":
      expressionSchema(condition.value, scope, `${path}.value`);
      return;
    case "not":
      validateCondition(condition.value, scope, `${path}.value`);
      return;
    case "and":
    case "or":
      condition.values.forEach((entry, index) =>
        validateCondition(entry, scope, `${path}.values[${index}]`),
      );
      return;
    default:
      throw failure("dataflow_invalid", path, "unsupported condition");
  }
}

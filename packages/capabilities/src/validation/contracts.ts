/**
 * Trusted contract lookup and typed data-schema checks.
 *
 * Contract definitions are injected by the composition layer. They are not
 * copied into Skills or hardcoded here. All schemas are validated before use
 * so a malformed trusted contract fails closed as unavailable.
 */

import type { ContractRef } from "@ludens/capabilities/registry/types";
import type {
  SkillCondition,
  SkillValueExpression,
} from "@ludens/capabilities/ir/types";
import {
  failure,
} from "@ludens/capabilities/validation/diagnostics";
import { deepFreeze } from "@ludens/capabilities/registry/identity";

export type SkillDataSchema =
  | {
      readonly type: "string" | "number" | "boolean" | "null";
    }
  | {
      readonly type: "array";
      readonly items: SkillDataSchema;
      readonly maxItems?: number;
    }
  | {
      readonly type: "object";
      readonly fields: Readonly<Record<string, SkillDataSchema>>;
      readonly optional?: readonly string[];
      readonly additional?: boolean;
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
    assertKnownKeys(object, ["type"], path);
    return { type };
  }
  if (type === "array") {
    assertKnownKeys(object, ["type", "items", "maxItems"], path);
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
    };
  }
  if (type === "object") {
    assertKnownKeys(
      object,
      ["type", "fields", "optional", "additional"],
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
      ...(object.additional === undefined
        ? {}
        : { additional: object.additional as boolean }),
    };
  }
  throw failure(
    "validation_unavailable",
    `${path}.type`,
    "is not a supported data schema",
  );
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
      return;
    case "string":
      if (typeof value !== "string") {
        throw failure("contract_mismatch", path, "must be a string");
      }
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw failure("contract_mismatch", path, "must be a finite number");
      }
      return;
    case "boolean":
      if (typeof value !== "boolean") {
        throw failure("contract_mismatch", path, "must be a boolean");
      }
      return;
    case "array": {
      if (!Array.isArray(value)) {
        throw failure("contract_mismatch", path, "must be an array");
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
        throw failure("contract_mismatch", path, "must be an object");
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
          throw failure("contract_mismatch", `${path}.${key}`, "is not a contract field");
        }
      }
      for (const [name, fieldSchema] of Object.entries(schema.fields)) {
        const present = Object.hasOwn(value, name);
        if (!present) {
          if (!isOptionalField(schema, name)) {
            throw failure("contract_mismatch", `${path}.${name}`, "is required");
          }
          continue;
        }
        validateDataValue(fieldSchema, value[name], `${path}.${name}`);
      }
      return;
    }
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
        throw failure("contract_mismatch", `${path}.${key}`, "is not a contract field");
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
  }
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
        return { type: "null" };
      }
      if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          throw failure("dataflow_invalid", path, "literal number must be finite");
        }
        return { type: "number" };
      }
      return { type: typeof value } as SkillDataSchema;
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
        throw failure("contract_mismatch", `${path}.${key}`, "is not a contract field");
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
    assertSchemaAssignable(
      expressionSchema(expression, scope, `${path}.${name}`),
      fieldSchema,
      `${path}.${name}`,
    );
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

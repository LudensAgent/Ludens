import { isPlainObject } from "@ludensagent/core/protocol/guards.ts";
import type { ToolArgumentIssue } from "@ludensagent/core/tools/types.ts";

const MAX_ISSUES = 10;
const MAX_VALIDATION_DEPTH = 2;
const OMITTED_ISSUE: ToolArgumentIssue = {
  path: "",
  message: "additional issues omitted",
};

const TYPE_CHECKS = {
  string: (value: unknown) => typeof value === "string",
  number: (value: unknown) =>
    typeof value === "number" && Number.isFinite(value),
  integer: (value: unknown) =>
    typeof value === "number" && Number.isInteger(value),
  boolean: (value: unknown) => typeof value === "boolean",
  array: (value: unknown) => Array.isArray(value),
  object: (value: unknown) => isPlainObject(value),
} satisfies Record<string, (value: unknown) => boolean>;

type SupportedType = keyof typeof TYPE_CHECKS;

function isSupportedType(value: string): value is SupportedType {
  return Object.hasOwn(TYPE_CHECKS, value);
}

function pointerSegment(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function childPath(path: string, key: string): string {
  return `${path}/${pointerSegment(key)}`;
}

/** Caps issue output at 10 entries, appending an omission notice if needed. */
export function limitToolArgumentIssues(
  issues: ToolArgumentIssue[]
): ToolArgumentIssue[] {
  if (issues.length <= MAX_ISSUES) {
    return issues;
  }
  return [...issues.slice(0, MAX_ISSUES - 1), OMITTED_ISSUE];
}

function validateObject(
  schema: Record<string, unknown>,
  value: Record<string, unknown>,
  path: string,
  depth: number,
  issues: ToolArgumentIssue[]
): void {
  const properties = isPlainObject(schema.properties)
    ? schema.properties
    : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        (name): name is string => typeof name === "string"
      )
    : [];

  for (const name of required) {
    if (!Object.hasOwn(value, name) || value[name] === undefined) {
      issues.push({ path: childPath(path, name), message: "is required" });
    }
  }

  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) {
      continue;
    }
    const propertySchema = properties[key];
    if (propertySchema === undefined) {
      if (schema.additionalProperties === false) {
        issues.push({
          path: childPath(path, key),
          message: "is not an allowed property",
        });
      }
      continue;
    }
    const firstIssueIndex = issues.length;
    validateValue(
      propertySchema,
      item,
      childPath(path, key),
      depth + 1,
      issues
    );
    const firstIssue = issues[firstIssueIndex];
    if (
      firstIssue && isPlainObject(propertySchema) &&
      Array.isArray(propertySchema.examples) && propertySchema.examples.length > 0
    ) {
      const example = JSON.stringify({ [key]: propertySchema.examples[0] });
      issues[firstIssueIndex] = { ...firstIssue, message: `${firstIssue.message}. Example: ${example}` };
    }
  }
}

function validateValue(
  schema: unknown,
  value: unknown,
  path: string,
  depth: number,
  issues: ToolArgumentIssue[]
): void {
  if (!isPlainObject(schema)) {
    return;
  }

  const type = schema.type;
  if (typeof type === "string" && isSupportedType(type)) {
    if (!TYPE_CHECKS[type](value)) {
      issues.push({ path, message: `expected ${type}` });
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => candidate === value)) {
      issues.push({ path, message: "must be one of the allowed values" });
    }
  }

  if (depth >= MAX_VALIDATION_DEPTH) {
    return;
  }

  if (type === "array" && Array.isArray(value)) {
    const items = schema.items;
    if (isPlainObject(items)) {
      for (const [index, item] of value.entries()) {
        validateValue(items, item, `${path}/${index}`, depth + 1, issues);
      }
    }
    return;
  }

  if (type === "object" && isPlainObject(value)) {
    validateObject(schema, value, path, depth, issues);
  }
}

/**
 * Validates arguments against the supported P0 JSON Schema subset.
 *
 * Supported keywords are type, properties, required, enum, items (one level),
 * and additionalProperties. A property's first JSON Schema example accompanies
 * its first validation issue. Nested validation stops after one object level and
 * one array-item level. Unknown keywords are ignored. Tools that depend on
 * anything beyond the subset must provide their own validateArguments hook.
 */
export function validateToolArguments(
  parameters: Record<string, unknown>,
  args: Record<string, unknown>
): ToolArgumentIssue[] {
  const issues: ToolArgumentIssue[] = [];

  if (!isPlainObject(args)) {
    return [{ path: "", message: "arguments must be an object" }];
  }
  if (!isPlainObject(parameters) || parameters.type !== "object") {
    return [{ path: "", message: "tool schema must be an object schema" }];
  }

  validateObject(parameters, args, "", 0, issues);
  return limitToolArgumentIssues(issues);
}

function validatePropertySchema(
  label: string,
  schema: unknown,
  depth: number,
  problems: string[]
): void {
  if (!isPlainObject(schema)) {
    problems.push(`${label} must be an object schema`);
    return;
  }

  const type = schema.type;
  if (type !== undefined) {
    if (typeof type !== "string" || !isSupportedType(type)) {
      problems.push(`${label}.type is not supported`);
      return;
    }
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      problems.push(`${label}.enum must be a non-empty array`);
    } else {
      const invalid = schema.enum.some(
        (value) =>
          value !== null &&
          typeof value !== "string" &&
          typeof value !== "number" &&
          typeof value !== "boolean"
      );
      if (invalid) {
        problems.push(`${label}.enum must contain primitive values`);
      } else if (typeof type === "string" && isSupportedType(type)) {
        if (!schema.enum.every((value) => TYPE_CHECKS[type](value))) {
          problems.push(`${label}.enum values must match type ${type}`);
        }
      }
    }
  }

  if (type === "array" && schema.items !== undefined) {
    if (!isPlainObject(schema.items)) {
      problems.push(`${label}.items must be an object schema`);
    } else if (depth < MAX_VALIDATION_DEPTH) {
      validatePropertySchema(
        `${label}.items`,
        schema.items,
        depth + 1,
        problems
      );
    }
  }

  if (type === "object" && schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      problems.push(`${label}.properties must be an object`);
    } else if (depth < MAX_VALIDATION_DEPTH) {
      validatePropertySchemas(schema.properties, problems, depth + 1);
    }
  }
}

function validatePropertySchemas(
  properties: Record<string, unknown>,
  problems: string[],
  depth: number
): void {
  for (const [name, schema] of Object.entries(properties)) {
    validatePropertySchema(
      `parameters.properties.${name}`,
      schema,
      depth,
      problems
    );
  }
}

/**
 * Structural validation for a tool's top-level parameter schema.
 *
 * Returns human-readable problems, or an empty array when the schema is usable
 * by the P0 validator. Unknown keywords are allowed so future tools can adopt
 * newer JSON Schema features without a registry change.
 */
export function validateToolParameterSchema(parameters: unknown): string[] {
  if (!isPlainObject(parameters)) {
    return ["parameters must be an object schema"];
  }
  const problems: string[] = [];
  if (parameters.type !== "object") {
    problems.push('parameters.type must be "object"');
  }
  if (
    parameters.properties !== undefined &&
    !isPlainObject(parameters.properties)
  ) {
    problems.push("parameters.properties must be an object");
  }
  if (parameters.required !== undefined) {
    if (
      !Array.isArray(parameters.required) ||
      !parameters.required.every(
        (name) => typeof name === "string" && name.length > 0
      )
    ) {
      problems.push("parameters.required must be an array of property names");
    } else if (isPlainObject(parameters.properties)) {
      for (const name of parameters.required) {
        if (!Object.hasOwn(parameters.properties, name)) {
          problems.push(
            `parameters.required references undeclared property: ${name}`
          );
        }
      }
    }
  }
  if (
    parameters.additionalProperties !== undefined &&
    typeof parameters.additionalProperties !== "boolean"
  ) {
    problems.push("parameters.additionalProperties must be a boolean");
  }
  if (isPlainObject(parameters.properties)) {
    validatePropertySchemas(parameters.properties, problems, 1);
  }
  return problems;
}

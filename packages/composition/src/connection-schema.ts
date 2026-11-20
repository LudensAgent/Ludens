/**
 * Minimal validator for the adapter module's `connectionSchema` subset.
 *
 * The console renders the same schema. Composition validates operator input
 * before a host is created, so malformed connections fail at the Session
 * boundary instead of inside an adapter. Supported keywords: type, properties,
 * required, additionalProperties, enum, minimum, maximum, minLength,
 * maxLength, and items for arrays. Unknown keywords are rejected so a module
 * cannot silently rely on validation this subset does not perform.
 */

const SUPPORTED_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "items",
  "description",
  "title",
  "default",
]);

export class ConnectionSchemaError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "ConnectionSchemaError";
    this.path = path;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new ConnectionSchemaError(path, message);
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return fail("<schema>", `unsupported type ${String(type)}`);
  }
}

function enumEquals(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

function validateNode(schema: unknown, value: unknown, path: string): void {
  if (!isRecord(schema)) {
    fail(path, "schema node must be an object");
  }
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      fail(path, `schema keyword ${key} is not supported`);
    }
  }
  if (schema.type !== undefined) {
    if (!matchesType(schema.type, value)) {
      fail(path, `must be of type ${String(schema.type)}`);
    }
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) {
      fail(path, "enum must be an array");
    }
    if (!schema.enum.some((entry) => enumEquals(entry, value))) {
      fail(path, `must be one of ${schema.enum.map(String).join(", ")}`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      fail(path, `must be at least ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      fail(path, `must be at most ${schema.maximum}`);
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      fail(path, `must be at least ${schema.minLength} characters`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      fail(path, `must be at most ${schema.maxLength} characters`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.items !== undefined) {
      value.forEach((entry, index) =>
        validateNode(schema.items, entry, `${path}[${index}]`)
      );
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  const properties = schema.properties;
  if (properties !== undefined && !isRecord(properties)) {
    fail(path, "properties must be an object");
  }
  const required = schema.required;
  if (required !== undefined) {
    if (
      !Array.isArray(required) ||
      !required.every((entry): entry is string => typeof entry === "string")
    ) {
      fail(path, "required must be a string array");
    }
    for (const key of required) {
      if (!Object.hasOwn(value, key)) {
        fail(path, `${key} is required`);
      }
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    const propertySchema =
      isRecord(properties) && Object.hasOwn(properties, key)
        ? properties[key]
        : undefined;
    if (propertySchema !== undefined) {
      validateNode(propertySchema, entry, `${path}.${key}`);
      continue;
    }
    if (schema.additionalProperties === false) {
      fail(path, `${key} is not an allowed property`);
    }
    if (isRecord(schema.additionalProperties)) {
      validateNode(schema.additionalProperties, entry, `${path}.${key}`);
    }
  }
}

export function validateConnection(
  schema: unknown,
  value: unknown
): void {
  validateNode(schema, value, "connection");
}

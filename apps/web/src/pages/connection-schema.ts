/**
 * The connection-schema subset rendered by the new-Session wizard.
 *
 * Supported: object properties of type string, number, integer, boolean and
 * enum values of string/number/boolean; top-level `required`; secret field
 * names; defaults; numeric bounds and `multipleOf`; and string `pattern`,
 * `minLength` and `maxLength`. Composition keywords, `const`, exclusive
 * bounds and anything else are reported as unsupported instead of being
 * guessed or silently dropped. Non-password `format` is an annotation and is
 * not interpreted here; the control plane still validates the canonical
 * connection schema.
 */

import { tr } from "@ludensagent/web/i18n";

export type ConnectionFieldType = "string" | "number" | "integer" | "boolean" | "enum";
export type ConnectionEnumValue = string | number | boolean;

export interface ConnectionField {
  readonly key: string;
  readonly label: string;
  readonly type: ConnectionFieldType;
  readonly required: boolean;
  readonly secret: boolean;
  readonly description?: string;
  readonly enumValues?: readonly ConnectionEnumValue[];
  readonly defaultValue?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly multipleOf?: number;
}

export interface UnsupportedField {
  readonly key: string;
  readonly type: string;
}

export interface ParsedConnectionSchema {
  readonly fields: readonly ConnectionField[];
  readonly unsupported: readonly UnsupportedField[];
}

export class ConnectionSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionSchemaError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

function enumList(value: unknown): readonly ConnectionEnumValue[] | undefined {
  return Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"
    )
    ? (value as readonly ConnectionEnumValue[])
    : undefined;
}

const UNSUPPORTED_KEYWORDS = [
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "$ref",
  "patternProperties",
  "dependentRequired",
  "const",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "if",
  "then",
  "else",
] as const;

function fieldFor(
  key: string,
  property: Record<string, unknown>,
  required: boolean,
  secretFields: ReadonlySet<string>
): ConnectionField | UnsupportedField {
  const rawType = property["type"];
  const unsupportedKeyword = UNSUPPORTED_KEYWORDS.find(
    (keyword) => property[keyword] !== undefined
  );
  if (unsupportedKeyword !== undefined) {
    return { key, type: `keyword ${unsupportedKeyword}` };
  }
  if (property["enum"] !== undefined) {
    const enumValues = enumList(property["enum"]);
    if (enumValues === undefined) {
      return { key, type: "invalid enum" };
    }
    return {
      key,
      label: optionalString(property["title"]) ?? key,
      type: "enum",
      required,
      secret: secretFields.has(key),
      ...(optionalString(property["description"]) === undefined
        ? {}
        : { description: optionalString(property["description"])! }),
      enumValues,
      ...(property["default"] === undefined ? {} : { defaultValue: property["default"] }),
    };
  }
  if (rawType === "string" || rawType === "number" || rawType === "integer" || rawType === "boolean") {
    return {
      key,
      label: optionalString(property["title"]) ?? key,
      type: rawType,
      required,
      secret:
        secretFields.has(key) ||
        property["format"] === "password" ||
        property["writeOnly"] === true,
      ...(optionalString(property["description"]) === undefined
        ? {}
        : { description: optionalString(property["description"])! }),
      ...(property["default"] === undefined ? {} : { defaultValue: property["default"] }),
      ...(optionalNumber(property["minimum"]) === undefined
        ? {}
        : { minimum: optionalNumber(property["minimum"])! }),
      ...(optionalNumber(property["maximum"]) === undefined
        ? {}
        : { maximum: optionalNumber(property["maximum"])! }),
      ...(optionalNumber(property["multipleOf"]) === undefined
        ? {}
        : { multipleOf: optionalNumber(property["multipleOf"])! }),
      ...(rawType === "string" && optionalString(property["pattern"]) !== undefined
        ? { pattern: optionalString(property["pattern"])! }
        : {}),
      ...(rawType === "string" && optionalNumber(property["minLength"]) !== undefined
        ? { minLength: optionalNumber(property["minLength"])! }
        : {}),
      ...(rawType === "string" && optionalNumber(property["maxLength"]) !== undefined
        ? { maxLength: optionalNumber(property["maxLength"])! }
        : {}),
    };
  }
  return { key, type: typeof rawType === "string" ? rawType : "unknown" };
}

function isUnsupported(
  field: ConnectionField | UnsupportedField
): field is UnsupportedField {
  return !("label" in field);
}

export function parseConnectionSchema(
  schema: unknown,
  secretFieldNames: readonly string[]
): ParsedConnectionSchema {
  if (!isRecord(schema)) {
    throw new ConnectionSchemaError("connection schema must be an object");
  }
  if (schema["type"] !== undefined && schema["type"] !== "object") {
    throw new ConnectionSchemaError('connection schema type must be "object"');
  }
  const properties = schema["properties"];
  if (!isRecord(properties)) {
    throw new ConnectionSchemaError(
      "connection schema must declare an object of properties"
    );
  }
  const required = new Set(stringList(schema["required"]) ?? []);
  const secrets = new Set(secretFieldNames);
  const parsed = Object.entries(properties).map(([key, property]) => {
    if (!isRecord(property)) {
      return { key, type: "unknown" } satisfies UnsupportedField;
    }
    return fieldFor(key, property, required.has(key), secrets);
  });
  return {
    fields: parsed.filter((field): field is ConnectionField => !isUnsupported(field)),
    unsupported: parsed.filter(isUnsupported),
  };
}

export function initialConnectionValues(
  fields: readonly ConnectionField[]
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of fields) {
    if (field.type === "boolean") {
      values[field.key] = field.defaultValue === true;
    } else if (
      typeof field.defaultValue === "string" ||
      typeof field.defaultValue === "number" ||
      typeof field.defaultValue === "boolean"
    ) {
      values[field.key] = String(field.defaultValue);
    } else {
      values[field.key] = "";
    }
  }
  return values;
}

export interface ConnectionValidation {
  readonly value: Readonly<Record<string, unknown>>;
  readonly errors: Readonly<Record<string, string>>;
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

export function validateConnection(
  schema: ParsedConnectionSchema,
  values: Readonly<Record<string, string | boolean>>
): ConnectionValidation {
  const errors: Record<string, string> = {};
  const value: Record<string, unknown> = {};
  for (const field of schema.fields) {
    const raw = values[field.key];
    if (field.type === "boolean") {
      value[field.key] = raw === true;
      continue;
    }
    if (isEmpty(raw)) {
      if (field.required) {
        errors[field.key] = tr("此项为必填。", "This field is required.");
      }
      continue;
    }
    if (field.type === "string") {
      const text = String(raw);
      if (field.minLength !== undefined && text.length < field.minLength) {
        errors[field.key] = tr(
          `至少需要 ${field.minLength} 个字符。`,
          `Must be at least ${field.minLength} characters.`
        );
        continue;
      }
      if (field.maxLength !== undefined && text.length > field.maxLength) {
        errors[field.key] = tr(
          `最多允许 ${field.maxLength} 个字符。`,
          `Must be at most ${field.maxLength} characters.`
        );
        continue;
      }
      if (field.pattern !== undefined) {
        let expression: RegExp;
        try {
          expression = new RegExp(field.pattern, "u");
        } catch {
          errors[field.key] = tr(
            "连接 schema 的 pattern 无效。",
            "Invalid pattern in connection schema."
          );
          continue;
        }
        if (!expression.test(text)) {
          errors[field.key] = tr("格式不符合要求。", "Invalid format.");
          continue;
        }
      }
      value[field.key] = text;
      continue;
    }
    if (field.type === "enum") {
      const matched = (field.enumValues ?? []).find(
        (candidate) => String(candidate) === String(raw)
      );
      if (matched === undefined) {
        errors[field.key] = tr("请选择允许的取值。", "Please select an allowed value.");
      } else {
        value[field.key] = matched;
      }
      continue;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      errors[field.key] = tr("请输入有效数字。", "Please enter a valid number.");
      continue;
    }
    if (field.type === "integer" && !Number.isSafeInteger(parsed)) {
      errors[field.key] = tr("请输入整数。", "Please enter an integer.");
      continue;
    }
    if (field.minimum !== undefined && parsed < field.minimum) {
      errors[field.key] = tr(
        `不得小于 ${field.minimum}。`,
        `Must be at least ${field.minimum}.`
      );
      continue;
    }
    if (field.maximum !== undefined && parsed > field.maximum) {
      errors[field.key] = tr(
        `不得大于 ${field.maximum}。`,
        `Must be at most ${field.maximum}.`
      );
      continue;
    }
    if (field.multipleOf !== undefined) {
      const ratio = parsed / field.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
        errors[field.key] = tr(
          `必须是 ${field.multipleOf} 的倍数。`,
          `Must be a multiple of ${field.multipleOf}.`
        );
        continue;
      }
    }
    value[field.key] = parsed;
  }
  return { value, errors };
}

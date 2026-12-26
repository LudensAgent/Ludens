/**
 * Deterministic, human-readable projection of a trusted Skill data schema.
 *
 * The text is derived only from the contract the validator uses. It describes
 * structure and cardinality; it never adds game knowledge, recommendations, or
 * next-step instructions. Callers may page the joined lines by character
 * offset without changing the projection.
 */

import {
  formatEnumValues,
  isOptionalField,
  type SkillDataSchema,
  type SkillScalarSchema,
} from "@ludensagent/capabilities/validation/contracts";

const INDENT = "  ";

function typeLabel(schema: SkillDataSchema): string {
  switch (schema.type) {
    case "array":
      return `array<${typeLabel(schema.items)}>`;
    case "object":
      return "object";
    default:
      return schema.type;
  }
}

function maxItemsHint(
  schema: SkillDataSchema,
  mode: "field" | "block",
): string {
  if (schema.type !== "array" || schema.maxItems === undefined) {
    return "";
  }
  return mode === "field"
    ? `, maxItems ${schema.maxItems}`
    : ` (maxItems ${schema.maxItems})`;
}

function additionalFieldsRule(
  schema: Extract<SkillDataSchema, { type: "object" }>,
): string {
  return `additional fields: ${
    schema.additional === true ? "allowed" : "rejected"
  }`;
}

const MAX_SIGNATURE_ENUM_VALUES = 8;
const MAX_SIGNATURE_NESTED_FIELDS = 6;

function scalarConstraintHints(
  schema: SkillScalarSchema,
  includeDescription = true,
): string[] {
  const hints: string[] = [];
  if (schema.type === "number") {
    if (schema.integer === true) {
      hints.push("integer");
    }
    if (schema.unit !== undefined) {
      hints.push(`unit ${schema.unit}`);
    }
    if (schema.minimum !== undefined || schema.maximum !== undefined) {
      hints.push(
        `range [${schema.minimum ?? "-inf"}, ${schema.maximum ?? "inf"}]`,
      );
    }
  }
  if (schema.enum !== undefined) {
    // The exact contract read discloses every allowed value; the listing
    // signature is the only capping projection.
    hints.push(`one of: ${formatEnumValues(schema.enum, schema.enum.length)}`);
  }
  if (includeDescription && schema.description !== undefined) {
    hints.push(schema.description);
  }
  return hints;
}

function fieldConstraintHints(schema: SkillDataSchema): string[] {
  if (schema.type === "array" || schema.type === "object") {
    return schema.description === undefined ? [] : [schema.description];
  }
  return scalarConstraintHints(schema);
}

function describeObject(
  schema: Extract<SkillDataSchema, { type: "object" }>,
  indent: string,
  lines: string[],
): void {
  for (const [name, field] of Object.entries(schema.fields)) {
    const requirement = isOptionalField(schema, name) ? "optional" : "required";
    const hints = fieldConstraintHints(field)
      .map((hint) => `; ${hint}`)
      .join("");
    lines.push(
      `${indent}- ${name}: ${typeLabel(field)} (${requirement}${maxItemsHint(
        field,
        "field",
      )}${hints})`,
    );
    describeNested(field, `${indent}${INDENT}`, lines);
  }
  for (const group of schema.requiredAnyOf ?? []) {
    lines.push(`${indent}require at least one of: ${group.join(" | ")}`);
  }
  lines.push(`${indent}${additionalFieldsRule(schema)}`);
}

/** Describes the value structure below a field or array element. */
function describeNested(
  schema: SkillDataSchema,
  indent: string,
  lines: string[],
): void {
  if (schema.type === "object") {
    describeObject(schema, indent, lines);
    return;
  }
  if (schema.type !== "array") {
    return;
  }
  const itemParts = [
    ...(schema.items.type === "array" && schema.items.maxItems !== undefined
      ? [`maxItems ${schema.items.maxItems}`]
      : []),
    ...fieldConstraintHints(schema.items),
  ];
  lines.push(
    `${indent}- item: ${typeLabel(schema.items)}${
      itemParts.length === 0 ? "" : ` (${itemParts.join("; ")})`
    }`,
  );
  if (schema.items.type === "object") {
    describeObject(schema.items, `${indent}${INDENT}`, lines);
  } else if (schema.items.type === "array") {
    describeNested(schema.items, `${indent}${INDENT}`, lines);
  }
}

/**
 * Project a data schema into stable lines: root type, required/optional
 * fields, nested object fields, array element structure with `maxItems`, and
 * the extra-field rule for every object.
 */
export function describeDataSchema(schema: SkillDataSchema): string[] {
  const rootHints =
    schema.type === "array" || schema.type === "object"
      ? []
      : scalarConstraintHints(schema, false);
  const lines = [
    `Root type: ${typeLabel(schema)}${maxItemsHint(schema, "block")}${
      rootHints.length === 0 ? "" : ` (${rootHints.join("; ")})`
    }`,
    ...(schema.description === undefined
      ? []
      : [`Description: ${schema.description}`]),
  ];
  describeNested(schema, "", lines);
  return lines;
}

function signatureType(schema: SkillDataSchema, depth = 0): string {
  if (schema.type === "array") {
    return `array<${signatureType(schema.items, depth)}>${
      schema.maxItems === undefined ? "" : `[max ${schema.maxItems}]`
    }`;
  }
  // Expand one level of nested object fields so callers can see immediate
  // parameter shapes in capability listings without guessing; deeper levels
  // collapse to `object` and the exact contract read remains authoritative.
  if (schema.type === "object") {
    if (depth >= 1) {
      return "object";
    }
    const entries = Object.entries(schema.fields);
    if (entries.length === 0) {
      return "{}";
    }
    const shown = entries
      .slice(0, MAX_SIGNATURE_NESTED_FIELDS)
      .map(
        ([name, field]) =>
          `${name}${isOptionalField(schema, name) ? "?" : ""}: ${signatureType(
            field,
            depth + 1,
          )}`,
      );
    if (entries.length > MAX_SIGNATURE_NESTED_FIELDS) {
      shown.push("...");
    }
    return `{${shown.join(", ")}}`;
  }
  const base = schema.type === "number" && schema.integer === true
    ? "int"
    : schema.type;
  // A bounded top-level catalog is often the only place a caller sees valid selectors.
  const catalog = depth === 0 && schema.enum && schema.enum.length <= 64
    ? schema.enum.map((value) => JSON.stringify(value)).join("|")
    : undefined;
  const values =
    // Match the compact catalog's 640-character tag including both braces.
    catalog !== undefined && catalog.length + 2 <= 640
      ? `{${catalog}}`
      : schema.enum === undefined
      ? ""
      : `{${schema.enum
          .slice(0, MAX_SIGNATURE_ENUM_VALUES)
          .map((value) => JSON.stringify(value))
          .join("|")}${
          schema.enum.length > MAX_SIGNATURE_ENUM_VALUES ? "|..." : ""
        }}`;
  if (depth >= 1) {
    return values.length > 0 ? values : base;
  }
  const unit = schema.unit === undefined ? "" : ` ${schema.unit}`;
  const range =
    schema.minimum === undefined && schema.maximum === undefined
      ? ""
      : ` [${schema.minimum ?? "-inf"},${schema.maximum ?? "inf"}]`;
  return `${base}${unit}${range}${values.length > 0 ? ` ${values}` : ""}`;
}

/**
 * One-line field signature for a trusted input contract. It is derived from
 * the same schema the validator uses and surfaces top-level fields plus one
 * level of nested object fields. Deeper structures collapse to `object`; the
 * exact contract read remains authoritative.
 */
export function describeSignature(schema: SkillDataSchema): string {
  if (schema.type !== "object") {
    return signatureType(schema, 0);
  }
  const fields = Object.entries(schema.fields)
    .map(
      ([name, field]) =>
        `${name}${isOptionalField(schema, name) ? "?" : ""}: ${signatureType(
          field,
          0,
        )}`,
    )
    .join(", ");
  if (schema.requiredAnyOf === undefined || schema.requiredAnyOf.length === 0) {
    return fields;
  }
  const groups = schema.requiredAnyOf
    .map((group) => `(${group.join("|")})`)
    .join(", ");
  return `${fields}; require one of ${groups}`;
}

/**
 * Truncates a rendered `skillId(params)` signature to `maxChars` without
 * slicing mid-enum, mid-object, or inside a UTF-16 surrogate pair. When a
 * top-level field boundary fits before the budget limit, truncates cleanly at
 * that boundary so trailing fields are never left half-printed.
 */
export function truncateSignature(
  text: string,
  maxChars: number,
  suffix = " ...(truncated; read inputContract)",
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const limit = Math.max(0, maxChars - suffix.length);
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let inString = false;
  let escaped = false;
  let lastFieldBoundary = -1;
  for (let i = 0; i < limit && i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (
      (ch === "," || ch === ";") &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 1
    ) {
      lastFieldBoundary = i;
    }
  }
  if (lastFieldBoundary > 0) {
    return `${text.slice(0, lastFieldBoundary)}${suffix}`;
  }
  const insideSurrogatePair =
    limit > 0 &&
    limit < text.length &&
    text.charCodeAt(limit) >= 0xdc00 &&
    text.charCodeAt(limit) <= 0xdfff &&
    text.charCodeAt(limit - 1) >= 0xd800 &&
    text.charCodeAt(limit - 1) <= 0xdbff;
  const end = insideSurrogatePair ? limit - 1 : limit;
  return `${text.slice(0, end)}${suffix}`;
}

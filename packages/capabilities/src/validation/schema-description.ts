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
} from "@ludens/capabilities/validation/contracts";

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

function signatureType(schema: SkillDataSchema): string {
  if (schema.type === "array") {
    return `array<${signatureType(schema.items)}>${
      schema.maxItems === undefined ? "" : `[max ${schema.maxItems}]`
    }`;
  }
  // A nested object stays compact here; its fields are in the exact contract.
  if (schema.type === "object") {
    return "object";
  }
  const base = schema.type === "number" && schema.integer === true
    ? "int"
    : schema.type;
  const unit = schema.unit === undefined ? "" : ` ${schema.unit}`;
  const range =
    schema.minimum === undefined && schema.maximum === undefined
      ? ""
      : ` [${schema.minimum ?? "-inf"},${schema.maximum ?? "inf"}]`;
  const values =
    schema.enum === undefined
      ? ""
      : ` {${schema.enum
          .slice(0, MAX_SIGNATURE_ENUM_VALUES)
          .map((value) => JSON.stringify(value))
          .join("|")}${
          schema.enum.length > MAX_SIGNATURE_ENUM_VALUES ? "|..." : ""
        }}`;
  return `${base}${unit}${range}${values}`;
}

/**
 * One-line field signature for a trusted input contract. It is derived from
 * the same schema the validator uses and keeps only what a caller needs to
 * choose a Skill and its top-level fields. Nested structures collapse to
 * `object`; the exact contract read remains authoritative.
 */
export function describeSignature(schema: SkillDataSchema): string {
  if (schema.type !== "object") {
    return signatureType(schema);
  }
  return Object.entries(schema.fields)
    .map(
      ([name, field]) =>
        `${name}${isOptionalField(schema, name) ? "?" : ""}: ${signatureType(
          field,
        )}`,
    )
    .join(", ");
}

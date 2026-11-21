/**
 * Deterministic, human-readable projection of a trusted Skill data schema.
 *
 * The text is derived only from the contract the validator uses. It describes
 * structure and cardinality; it never adds game knowledge, recommendations, or
 * next-step instructions. Callers may page the joined lines by character
 * offset without changing the projection.
 */

import {
  isOptionalField,
  type SkillDataSchema,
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

function describeObject(
  schema: Extract<SkillDataSchema, { type: "object" }>,
  indent: string,
  lines: string[],
): void {
  for (const [name, field] of Object.entries(schema.fields)) {
    const requirement = isOptionalField(schema, name) ? "optional" : "required";
    lines.push(
      `${indent}- ${name}: ${typeLabel(field)} (${requirement}${maxItemsHint(
        field,
        "field",
      )})`,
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
  lines.push(
    `${indent}- item: ${typeLabel(schema.items)}${maxItemsHint(
      schema.items,
      "block",
    )}`,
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
  const lines = [
    `Root type: ${typeLabel(schema)}${maxItemsHint(schema, "block")}`,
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
  return schema.type === "object" ? "object" : schema.type;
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

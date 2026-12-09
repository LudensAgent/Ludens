/**
 * Typed world property keys and values.
 *
 * Property keys are an open namespace, not a Minecraft-only enum. Values are
 * a bounded discriminated union: arbitrary JSON is allowed only through an
 * explicit `json` value with a schema id and size/depth limits.
 */

import type { ResourceRef } from "@ludensagent/cognitive-resources/contracts";

export interface WorldPropertyKey {
  readonly namespace: string;
  readonly name: string;
}

export const WORLD_PROPERTY_VALUE_TYPES = [
  "null",
  "boolean",
  "number",
  "string",
  "enum",
  "reference",
  "json",
] as const;

export type WorldPropertyValueType =
  (typeof WORLD_PROPERTY_VALUE_TYPES)[number];

export type WorldPropertyValue =
  | { readonly type: "null" }
  | { readonly type: "boolean"; readonly value: boolean }
  | {
      readonly type: "number";
      readonly value: number;
      readonly unit?: string;
    }
  | { readonly type: "string"; readonly value: string }
  | {
      readonly type: "enum";
      readonly value: string;
      readonly namespace?: string;
    }
  | { readonly type: "reference"; readonly value: ResourceRef }
  | {
      readonly type: "json";
      readonly schemaId: string;
      readonly value: unknown;
    };

export const WORLD_PROPERTY_LIMITS = {
  maxNamespaceChars: 128,
  maxNameChars: 128,
  maxStringChars: 2_048,
  maxUnitChars: 64,
  maxSchemaIdChars: 256,
  maxJsonBytes: 8_192,
  maxJsonDepth: 8,
  maxJsonNodes: 256,
  maxJsonKeyChars: 128,
} as const;

export function worldPropertyKeyText(key: WorldPropertyKey): string {
  return `${key.namespace}:${key.name}`;
}

/**
 * Stable JSON used for semantic equality and idempotency. Object keys are
 * sorted; array order is preserved. Callers must have validated that the
 * value is bounded plain JSON.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return "null";
}

/**
 * Canonical semantic form of a property value. The discriminator is part of
 * the form, so `{type:"number",value:1}` never compares equal to
 * `{type:"string",value:"1"}`.
 */
export function canonicalWorldPropertyValue(
  value: WorldPropertyValue,
): string {
  switch (value.type) {
    case "null":
      return "null";
    case "boolean":
      return canonicalJson({ t: "boolean", v: value.value });
    case "number":
      return canonicalJson({
        t: "number",
        v: value.value,
        u: value.unit ?? null,
      });
    case "string":
      return canonicalJson({ t: "string", v: value.value });
    case "enum":
      return canonicalJson({
        t: "enum",
        v: value.value,
        n: value.namespace ?? null,
      });
    case "reference":
      return canonicalJson({ t: "reference", v: value.value });
    case "json":
      return canonicalJson({
        t: "json",
        s: value.schemaId,
        v: canonicalJson(value.value),
      });
  }
}


/**
 * Bounded JSON check used by the runtime parser. The walk enforces depth,
 * node count and string length; serialized size is checked separately at the
 * boundary.
 */
export function isBoundedJson(
  value: unknown,
  depth = 0,
  budget = { nodes: 0 },
): boolean {
  if (budget.nodes >= WORLD_PROPERTY_LIMITS.maxJsonNodes) {
    return false;
  }
  budget.nodes += 1;

  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return true;
  }
  if (typeof value === "string") {
    return value.length <= WORLD_PROPERTY_LIMITS.maxStringChars;
  }
  if (depth >= WORLD_PROPERTY_LIMITS.maxJsonDepth) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.every((item) => isBoundedJson(item, depth + 1, budget));
  }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return false;
    }
    return Object.entries(value).every(
      ([key, item]) =>
        key.length <= WORLD_PROPERTY_LIMITS.maxJsonKeyChars &&
        isBoundedJson(item, depth + 1, budget),
    );
  }
  return false;
}

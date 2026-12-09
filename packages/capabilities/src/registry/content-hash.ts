/**
 * Canonical content identity for Skill definitions.
 *
 * L6.1 fixes one canonicalization rule. The semantic projection is a strict,
 * closed whitelist; object keys are sorted by Unicode code point, arrays keep
 * their declared order, strings are hashed as-is in UTF-8, and only finite
 * JSON numbers plus plain objects/arrays/null/strings/booleans are accepted.
 *
 * The algorithm prefix and canonicalization version are part of the hashed
 * envelope, so a future rule change produces a distinguishable identity.
 */

import { createHash } from "node:crypto";

import {
  invalidInput,
  RegistryError,
} from "@ludensagent/capabilities/registry/errors";
import {
  DEFINITION_SEMANTIC_FIELDS,
  deepFreeze,
  normalizeDefinitionInput,
} from "@ludensagent/capabilities/registry/identity";
import type {
  NormalizedSkillDefinitionInput,
  SkillDefinition,
  SkillDefinitionInput,
} from "@ludensagent/capabilities/registry/types";
import {
  CANONICALIZATION_VERSION,
  CONTENT_SCHEMA_VERSION,
} from "@ludensagent/capabilities/registry/types";

function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left);
  const rightPoints = Array.from(right);
  const length = Math.min(leftPoints.length, rightPoints.length);

  for (let index = 0; index < length; index += 1) {
    const leftPoint = leftPoints[index]!.codePointAt(0)!;
    const rightPoint = rightPoints[index]!.codePointAt(0)!;
    if (leftPoint !== rightPoint) {
      return leftPoint - rightPoint;
    }
  }

  return leftPoints.length - rightPoints.length;
}

function canonicalize(
  value: unknown,
  path: string,
  seen: Set<object>,
): string {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw invalidInput(path, "must be a finite number");
      }
      if (Object.is(value, -0)) {
        throw invalidInput(path, "must not be negative zero");
      }
      return JSON.stringify(value);
    case "undefined":
      throw invalidInput(path, "must not be undefined");
    case "bigint":
    case "function":
    case "symbol":
      throw invalidInput(path, `must not be a ${typeof value}`);
    default:
      break;
  }

  const object = value as Record<string, unknown> | readonly unknown[];
  if (seen.has(object)) {
    throw invalidInput(path, "must not contain circular references");
  }
  seen.add(object);

  let canonical: string;
  if (Array.isArray(object)) {
    const keys = Object.keys(object);
    const indices = keys.filter((key) => /^(0|[1-9]\d*)$/.test(key));
    if (indices.length !== object.length) {
      throw invalidInput(path, "must not be sparse");
    }
    if (keys.length !== object.length) {
      throw invalidInput(path, "must not contain non-index properties");
    }
    if (Object.getOwnPropertySymbols(object).length > 0) {
      throw invalidInput(path, "must not contain symbol keys");
    }

    canonical = `[${object
      .map((entry, index) => canonicalize(entry, `${path}[${index}]`, seen))
      .join(",")}]`;
  } else {
    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalidInput(path, "must be a plain object");
    }
    if (Object.getOwnPropertySymbols(object).length > 0) {
      throw invalidInput(path, "must not contain symbol keys");
    }

    const keys = Object.keys(object).sort(compareCodePoints);
    canonical = `{${keys
      .map((key) => {
        const entry = (object as Record<string, unknown>)[key];
        return `${JSON.stringify(key)}:${canonicalize(
          entry,
          `${path}.${key}`,
          seen,
        )}`;
      })
      .join(",")}}`;
  }

  seen.delete(object);
  return canonical;
}

/**
 * Serialize a value using the fixed canonical JSON rule. This is an internal
 * seam used to test the rule directly; callers normally use
 * `computeContentHash`.
 */
export function canonicalizeJson(value: unknown, path = "value"): string {
  return canonicalize(value, path, new Set<object>());
}

function pickSemanticFields(
  source: NormalizedSkillDefinitionInput | SkillDefinition,
): Record<string, unknown> {
  const record = source as unknown as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const field of DEFINITION_SEMANTIC_FIELDS) {
    picked[field] = record[field];
  }
  return picked;
}

function hashNormalizedDefinition(
  definition: NormalizedSkillDefinitionInput,
): string {
  const projection = {
    canonicalizationVersion: CANONICALIZATION_VERSION,
    contentSchemaVersion: CONTENT_SCHEMA_VERSION,
    ...pickSemanticFields(definition),
  };

  const canonical = canonicalizeJson(projection, "definition");
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `sha256:${digest}`;
}

function definitionToInput(
  definition: SkillDefinition,
): SkillDefinitionInput {
  return pickSemanticFields(definition) as unknown as SkillDefinitionInput;
}

export function computeContentHash(input: SkillDefinitionInput): string {
  return hashNormalizedDefinition(normalizeDefinitionInput(input));
}

export function contentHashOfDefinition(
  definition: SkillDefinition,
): string {
  if (definition.contentSchemaVersion !== CONTENT_SCHEMA_VERSION) {
    throw new RegistryError(
      "unsupported_schema",
      `definition.contentSchemaVersion must be ${CONTENT_SCHEMA_VERSION}`,
      { objectType: "definition" },
    );
  }
  return hashNormalizedDefinition(
    normalizeDefinitionInput(definitionToInput(definition), "definition"),
  );
}

export function withContentHash(
  input: SkillDefinitionInput,
): SkillDefinition {
  const normalized = normalizeDefinitionInput(input);
  return deepFreeze({
    ...normalized,
    contentSchemaVersion: CONTENT_SCHEMA_VERSION,
    contentHash: hashNormalizedDefinition(normalized),
  });
}

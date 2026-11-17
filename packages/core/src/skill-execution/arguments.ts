import type { SkillRef } from "@ludens/capabilities/contracts";
import { ExecutionError } from "@ludens/core/execution/errors.ts";
import { isRecord } from "@ludens/core/protocol/guards.ts";

export interface SkillStartArguments {
  readonly skill: SkillRef;
  readonly inputs: Record<string, unknown>;
}

function readSkillRef(value: unknown): SkillRef {
  if (!isRecord(value)) {
    throw new ExecutionError(
      "invalid_input",
      "skill must be an exact SkillRef object",
    );
  }
  const allowed = new Set([
    "namespace",
    "skillId",
    "version",
    "contentHash",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ExecutionError(
        "invalid_input",
        `skill.${key} is not accepted`,
      );
    }
  }
  for (const field of allowed) {
    const fieldValue = value[field];
    if (typeof fieldValue !== "string" || fieldValue.length === 0) {
      throw new ExecutionError(
        "invalid_input",
        `skill.${field} must be a non-empty string`,
      );
    }
    if (field === "version" && fieldValue === "latest") {
      throw new ExecutionError(
        "invalid_input",
        "skill.version must be an exact version, not latest",
      );
    }
  }
  return {
    namespace: value.namespace as string,
    skillId: value.skillId as string,
    version: value.version as string,
    contentHash: value.contentHash as string,
  };
}

/**
 * Validate the stable start payload. Environment, binding, grant, budget,
 * execution id, and tool-name fields are intentionally rejected.
 */
export function readSkillStartArguments(
  value: Record<string, unknown>,
): SkillStartArguments {
  for (const key of Object.keys(value)) {
    if (key !== "skill" && key !== "inputs") {
      throw new ExecutionError(
        "invalid_input",
        `argument ${key} is not accepted by the skill bridge`,
      );
    }
  }
  if (!isRecord(value.inputs)) {
    throw new ExecutionError(
      "invalid_input",
      "inputs must be an object",
    );
  }
  return {
    skill: readSkillRef(value.skill),
    inputs: value.inputs,
  };
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(
        ([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`,
      );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type {
  SkillCondition,
  SkillValueExpression,
} from "@ludensagent/capabilities/ir/types";
import {
  MAX_SEQUENCE_STEPS,
  SEQUENCE_PLAN_ID_PATTERN,
} from "@ludensagent/capabilities/resolution";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import {
  isCursorHandle,
  isDocumentHandle,
} from "@ludensagent/core/extensions/tool-projection.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";

const DIRECT_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*__[a-z][a-z0-9_]*$/;

export type SkillHandleResolver = (handle: string) => SkillRef | undefined;

export interface SkillStartArguments {
  readonly skill: SkillRef;
  readonly inputs: Record<string, unknown>;
  readonly focusRef?: string;
  readonly replaceActive?: boolean;
}

function readReplaceActive(value: unknown): boolean {
  if (value !== undefined && typeof value !== "boolean") {
    throw new ExecutionError("invalid_input", "replaceActive must be a boolean");
  }
  return value === true;
}

/** Keep an optional focus annotation to one line and 64 Unicode characters. */
export function normalizeFocusRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.trim().replace(/\s+/gu, " ");
  return line.match(/^.{1,64}/u)?.[0].trimEnd();
}

function readSkillRef(
  value: unknown,
  resolveSkillHandle?: SkillHandleResolver,
): SkillRef {
  if (typeof value === "string") {
    if (resolveSkillHandle !== undefined) {
      const resolved = resolveSkillHandle(value);
      if (resolved !== undefined) {
        return resolved;
      }
    }
    const boundedHandle = value.slice(0, 64);
    if (isDocumentHandle(value)) {
      throw new ExecutionError(
        "invalid_input",
        `handle ${boundedHandle} is a document handle for resource__read, not a skill handle (sk_...) for skill__execute`,
      );
    }
    if (isCursorHandle(value)) {
      throw new ExecutionError(
        "invalid_input",
        `handle ${boundedHandle} is a pagination cursor, not a skill handle (sk_...) for skill__execute`,
      );
    }
    if (value.trimStart().startsWith("{")) {
      throw new ExecutionError(
        "invalid_input",
        "skill must be a discovered Skill name, short skill handle (sk_...), or a SkillRef JSON object, not a JSON-encoded string",
      );
    }
    if (DIRECT_TOOL_NAME_PATTERN.test(value)) {
      throw new ExecutionError(
        "invalid_input",
        `${boundedHandle} is a direct tool name, not a skill identifier; invoke ${boundedHandle} directly as a tool instead of passing it to skill__execute or skill__sequence`,
      );
    }
    throw new ExecutionError(
      "invalid_input",
      `skill identifier ${boundedHandle} is unknown, ambiguous, or expired (handles reset across restarts); call capability__list to obtain a current skill name or handle`,
    );
  }
  if (!isRecord(value)) {
    throw new ExecutionError(
      "invalid_input",
      "skill must be a discovered Skill name, skill handle from capability__list, or an exact SkillRef object",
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
  resolveSkillHandle?: SkillHandleResolver,
): SkillStartArguments {
  for (const key of Object.keys(value)) {
    if (!["skill", "inputs", "thought", "focusRef", "replaceActive"].includes(key)) {
      throw new ExecutionError(
        "invalid_input",
        `argument ${key} is not accepted by the skill bridge`,
      );
    }
  }
  const rawInputs = value.inputs === undefined ? {} : value.inputs;
  if (!isRecord(rawInputs)) {
    throw new ExecutionError(
      "invalid_input",
      "inputs must be an object",
    );
  }
  const focusRef = normalizeFocusRef(value.focusRef);
  return {
    skill: readSkillRef(value.skill, resolveSkillHandle),
    inputs: rawInputs,
    ...(focusRef === undefined ? {} : { focusRef }),
    ...(readReplaceActive(value.replaceActive) ? { replaceActive: true } : {}),
  };
}

export interface SkillSequenceLimits {
  readonly maxCalls?: number;
  readonly maxDepth?: number;
  readonly maxLoopIterations?: number;
}

export interface SkillSequenceStepArguments {
  readonly callId: string;
  readonly skill: SkillRef;
  readonly inputs: Readonly<Record<string, SkillValueExpression>>;
  readonly condition?: SkillCondition;
}

export interface SkillSequenceArguments {
  readonly steps: readonly SkillSequenceStepArguments[];
  readonly onError?: "continue" | "stop";
  readonly limits?: SkillSequenceLimits;
  readonly focusRef?: string;
  readonly replaceActive?: boolean;
}

const MAX_EXPRESSION_DEPTH = 8;
const MAX_EXPRESSION_KEYS = 64;
const MAX_PATH_SEGMENTS = 16;
const COMPARISONS = new Set([
  "eq",
  "neq",
  "lt",
  "lte",
  "gt",
  "gte",
]);

function readValuePath(value: unknown, path: string): readonly string[] {
  if (!isNonEmptyString(value)) {
    throw new ExecutionError(
      "invalid_input",
      `${path} must be a non-empty dotted path`,
    );
  }
  const segments = value.split(".");
  if (
    segments.length > MAX_PATH_SEGMENTS ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "__proto__" ||
        segment === "constructor" ||
        segment === "prototype"
    )
  ) {
    throw new ExecutionError("invalid_input", `${path} is not a valid path`);
  }
  return segments;
}

function fromReference(
  value: unknown,
  path: string,
): {
  readonly type: "ref";
  readonly source: "call";
  readonly callId: string;
  readonly path: readonly string[];
} {
  if (!isRecord(value)) {
    throw new ExecutionError("invalid_input", `${path} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "step" && key !== "path") {
      throw new ExecutionError(
        "invalid_input",
        `${path}.${key} is not accepted`,
      );
    }
  }
  if (
    !isNonEmptyString(value.step) ||
    !SEQUENCE_PLAN_ID_PATTERN.test(value.step)
  ) {
    throw new ExecutionError(
      "invalid_input",
      `${path}.step must be a prior step id`,
    );
  }
  return {
    type: "ref",
    source: "call",
    callId: value.step,
    path: readValuePath(value.path, `${path}.path`),
  };
}

function literalExpression(
  value: unknown,
  path: string,
): SkillValueExpression {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return { type: "literal", value };
  }
  throw new ExecutionError(
    "invalid_input",
    `${path} must be a string, number, boolean or null literal`,
  );
}

function readExpression(
  value: unknown,
  path: string,
  depth: number,
): SkillValueExpression {
  if (depth > MAX_EXPRESSION_DEPTH) {
    throw new ExecutionError("invalid_input", `${path} is nested too deeply`);
  }
  if (Array.isArray(value)) {
    return {
      type: "array",
      items: value.map((item, index) =>
        readExpression(item, `${path}[${index}]`, depth + 1),
      ),
    };
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.includes("$from")) {
      if (keys.length !== 1) {
        throw new ExecutionError(
          "invalid_input",
          `${path} cannot combine $from with other fields`,
        );
      }
      return fromReference(value.$from, `${path}.$from`);
    }
    if (keys.length > MAX_EXPRESSION_KEYS) {
      throw new ExecutionError(
        "invalid_input",
        `${path} has too many fields`,
      );
    }
    const fields: Record<string, SkillValueExpression> = {};
    for (const key of keys) {
      fields[key] = readExpression(value[key], `${path}.${key}`, depth + 1);
    }
    return { type: "object", fields };
  }
  return literalExpression(value, path);
}

function readStepInputs(
  value: unknown,
  path: string,
): Readonly<Record<string, SkillValueExpression>> {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new ExecutionError(
      "invalid_input",
      `${path} must be an object`,
    );
  }
  const fields: Record<string, SkillValueExpression> = {};
  for (const [key, item] of Object.entries(value)) {
    fields[key] = readExpression(item, `${path}.${key}`, 0);
  }
  return fields;
}

function readStepCondition(
  value: unknown,
  path: string,
): SkillCondition {
  if (!isRecord(value)) {
    throw new ExecutionError(
      "invalid_input",
      `${path} must be an object`,
    );
  }
  for (const key of Object.keys(value)) {
    if (
      key !== "step" &&
      key !== "path" &&
      key !== "cmp" &&
      key !== "value"
    ) {
      throw new ExecutionError(
        "invalid_input",
        `${path}.${key} is not accepted`,
      );
    }
  }
  const left = fromReference(
    { step: value.step, path: value.path },
    `${path}.$from`
  );
  if (value.cmp === undefined) {
    throw new ExecutionError(
      "invalid_input",
      `${path}.cmp must be one of eq, neq, lt, lte, gt, gte, exists`,
    );
  }
  if (value.cmp === "exists") {
    if (value.value !== undefined) {
      throw new ExecutionError(
        "invalid_input",
        `${path}.value is not accepted with exists`,
      );
    }
    return { op: "exists", value: left };
  }
  if (typeof value.cmp !== "string" || !COMPARISONS.has(value.cmp)) {
    throw new ExecutionError(
      "invalid_input",
      `${path}.cmp must be one of eq, neq, lt, lte, gt, gte, exists`,
    );
  }
  return {
    op: "compare",
    cmp: value.cmp as "eq" | "neq" | "lt" | "lte" | "gt" | "gte",
    left,
    right: literalExpression(value.value, `${path}.value`),
  };
}

function readSequenceLimits(value: unknown): SkillSequenceLimits | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ExecutionError("invalid_input", "limits must be an object");
  }
  const limits: {
    maxCalls?: number;
    maxDepth?: number;
    maxLoopIterations?: number;
  } = {};
  for (const key of Object.keys(value)) {
    if (
      key !== "maxCalls" &&
      key !== "maxDepth" &&
      key !== "maxLoopIterations"
    ) {
      throw new ExecutionError(
        "invalid_input",
        `limits.${key} is not accepted`,
      );
    }
    const item = value[key];
    if (
      typeof item !== "number" ||
      !Number.isInteger(item) ||
      item < 1
    ) {
      throw new ExecutionError(
        "invalid_input",
        `limits.${key} must be a positive integer`,
      );
    }
    limits[key] = item;
  }
  return Object.keys(limits).length === 0 ? undefined : limits;
}

/**
 * Validate an Agent-authored one-shot sequence payload. Unknown top-level
 * fields and execution-owned fields are rejected; references may only point to
 * a prior step id, which the resolver checks again during IR analysis.
 */
export function readSkillSequenceArguments(
  value: Record<string, unknown>,
  resolveSkillHandle?: SkillHandleResolver,
): SkillSequenceArguments {
  for (const key of Object.keys(value)) {
    if (!["steps", "onError", "limits", "thought", "focusRef", "replaceActive"].includes(key)) {
      if (key === "inputs" || key === "skill") {
        throw new ExecutionError(
          "invalid_input",
          `argument ${key} is not accepted at the top level of skill__sequence; pass steps: [{ skill: "<skillId>", inputs: { ... } }]`,
        );
      }
      throw new ExecutionError(
        "invalid_input",
        `argument ${key} is not accepted by the skill bridge`,
      );
    }
  }
  const rawOnError = value.onError;
  if (
    rawOnError !== undefined &&
    rawOnError !== "continue" &&
    rawOnError !== "stop"
  ) {
    throw new ExecutionError(
      "invalid_input",
      'onError must be "continue" or "stop"',
    );
  }
  if (
    !Array.isArray(value.steps) ||
    value.steps.length < 1 ||
    value.steps.length > MAX_SEQUENCE_STEPS
  ) {
    throw new ExecutionError(
      "invalid_input",
      `steps must contain 1-${MAX_SEQUENCE_STEPS} entries like [{ skill: "<skillId>", inputs: { ... } }]`,
    );
  }
  const reservedExplicitIds = new Set<string>();
  for (const raw of value.steps) {
    if (isRecord(raw) && isNonEmptyString(raw.id) && SEQUENCE_PLAN_ID_PATTERN.test(raw.id)) {
      reservedExplicitIds.add(raw.id);
    }
  }
  const ids = new Set<string>();
  const steps = value.steps.map((raw, index) => {
    const path = `steps[${index}]`;
    if (!isRecord(raw)) {
      throw new ExecutionError("invalid_input", `${path} must be an object`);
    }
    for (const key of Object.keys(raw)) {
      if (
        key !== "id" &&
        key !== "skill" &&
        key !== "inputs" &&
        key !== "when"
      ) {
        throw new ExecutionError(
          "invalid_input",
          `${path}.${key} is not accepted`,
        );
      }
    }
    let callId: string;
    if (raw.id === undefined) {
      let suffix = index + 1;
      callId = `step_${suffix}`;
      while (ids.has(callId) || reservedExplicitIds.has(callId)) {
        suffix += 1;
        callId = `step_${suffix}`;
      }
    } else if (
      !isNonEmptyString(raw.id) ||
      !SEQUENCE_PLAN_ID_PATTERN.test(raw.id) ||
      ids.has(raw.id)
    ) {
      throw new ExecutionError(
        "invalid_input",
        `${path}.id must be a unique 1-64 char identifier`,
      );
    } else {
      callId = raw.id;
    }
    ids.add(callId);
    if (raw.skill === undefined) {
      throw new ExecutionError(
        "invalid_input",
        `${path}.skill is required (each step needs { skill: "<skillId>", inputs?: { ... } })`,
      );
    }
    return {
      callId,
      skill: readSkillRef(raw.skill, resolveSkillHandle),
      inputs: readStepInputs(raw.inputs, `${path}.inputs`),
      ...(raw.when === undefined
        ? {}
        : { condition: readStepCondition(raw.when, `${path}.when`) }),
    };
  });
  const limits = readSequenceLimits(value.limits);
  const focusRef = normalizeFocusRef(value.focusRef);
  return {
    steps,
    ...(rawOnError === undefined ? {} : { onError: rawOnError }),
    ...(limits === undefined ? {} : { limits }),
    ...(focusRef === undefined ? {} : { focusRef }),
    ...(readReplaceActive(value.replaceActive) ? { replaceActive: true } : {}),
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

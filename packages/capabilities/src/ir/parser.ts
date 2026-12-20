/**
 * Strict parser for the schema-1 Skill IR.
 *
 * The parser validates the static JSON shape and declared bounds only. Contract
 * shapes and data-flow reachability are validated by the L6.3 validator. Any
 * unknown field, node, source, operator, or over-limit structure fails closed.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  deepFreeze,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import {
  DEFAULT_SKILL_IR_LIMITS,
  SKILL_IR_FORMAT,
  SKILL_IR_LIMIT_KEYS,
  SKILL_IR_SCHEMA_VERSION,
} from "@ludensagent/capabilities/ir/types";
import type {
  ResolvedSkillIrLimits,
  SkillComparisonOperator,
  SkillCondition,
  SkillIrDocument,
  SkillIrLimits,
  SkillIrNode,
  SkillIrParseResult,
  SkillValueExpression,
  SkillValuePath,
} from "@ludensagent/capabilities/ir/types";
import {
  SkillValidationFailure,
  failure,
} from "@ludensagent/capabilities/validation/diagnostics";
import { readSkillDataSchema } from "@ludensagent/capabilities/validation/contracts";

const MAX_PATH_SEGMENT_CHARS = 200;
const MAX_PATH_SEGMENTS = 16;
const MAX_RECORD_FIELDS = 64;
const MAX_LITERAL_ARRAY_ITEMS = 64;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const COMPARISON_OPERATORS: readonly SkillComparisonOperator[] = [
  "eq",
  "neq",
  "lt",
  "lte",
  "gt",
  "gte",
];
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

interface ParseState {
  readonly limits: ResolvedSkillIrLimits;
  readonly callIds: Set<string>;
  nodeCount: number;
  maxDepth: number;
  callSites: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function joinPath(path: string, key: string | number): string {
  return typeof key === "number" ? `${path}[${key}]` : `${path}.${key}`;
}

function readRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw failure("invalid_ir", path, "must be an object");
  }
  const record: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw failure("invalid_ir", joinPath(path, key), "is not a supported key");
    }
    record[key] = value[key];
  }
  return record;
}

function assertKnownKeys(
  object: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(object).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw failure(
      "invalid_ir",
      joinPath(path, unknown),
      "is not a supported field",
    );
  }
}

function readArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw failure("invalid_ir", path, "must be an array");
  }
  return value;
}

function readNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw failure("invalid_ir", path, "must be a non-empty string");
  }
  return value;
}

function readIdentifier(value: unknown, path: string): string {
  const text = readNonEmptyString(value, path);
  if (text.length > MAX_PATH_SEGMENT_CHARS) {
    throw failure("invalid_ir", path, "is too long");
  }
  if (CONTROL_CHARACTER_PATTERN.test(text)) {
    throw failure("invalid_ir", path, "must not contain control characters");
  }
  if (DANGEROUS_KEYS.has(text)) {
    throw failure("invalid_ir", path, "is not a supported identifier");
  }
  return text;
}

function readStopMode(
  value: unknown,
  path: string,
): "continue" | "stop" {
  if (value !== "continue" && value !== "stop") {
    throw failure("invalid_ir", path, 'must be "continue" or "stop"');
  }
  return value;
}

function readPositiveInteger(
  value: unknown,
  path: string,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > max
  ) {
    throw failure(
      "invalid_ir",
      path,
      `must be an integer between 1 and ${max}`,
    );
  }
  return value;
}

function resolveLimits(limits: SkillIrLimits | undefined): ResolvedSkillIrLimits {
  if (limits === undefined) {
    return DEFAULT_SKILL_IR_LIMITS;
  }
  if (!isRecord(limits)) {
    throw failure("invalid_input", "limits", "must be an object");
  }
  const unknown = Object.keys(limits).find(
    (key) => !(SKILL_IR_LIMIT_KEYS as readonly string[]).includes(key),
  );
  if (unknown !== undefined) {
    throw failure(
      "invalid_input",
      `limits.${unknown}`,
      "is not a supported field",
    );
  }
  const resolved = { ...DEFAULT_SKILL_IR_LIMITS } as Record<string, number>;
  for (const key of SKILL_IR_LIMIT_KEYS) {
    const value = limits[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      throw failure("invalid_input", `limits.${key}`, "must be a positive integer");
    }
    resolved[key] = value;
  }
  return resolved as unknown as ResolvedSkillIrLimits;
}

function parsePath(value: unknown, path: string): SkillValuePath {
  const entries = readArray(value, path);
  if (entries.length > MAX_PATH_SEGMENTS) {
    throw failure("invalid_ir", path, "has too many segments");
  }
  return entries.map((entry, index) =>
    readIdentifier(entry, joinPath(path, index)),
  );
}

function parseValueExpression(
  value: unknown,
  path: string,
  depth: number,
  state: ParseState,
): SkillValueExpression {
  if (depth > state.limits.maxValueDepth) {
    throw failure("resolver_limit_exceeded", path, "value expression is too deep");
  }
  const object = readRecord(value, path);
  const type = object.type;
  if (type === "literal") {
    assertKnownKeys(object, ["type", "value"], path);
    const literal = object.value;
    const isPrimitive =
      literal === null ||
      typeof literal === "string" ||
      typeof literal === "boolean" ||
      (typeof literal === "number" &&
        Number.isFinite(literal) &&
        !Object.is(literal, -0));
    if (!isPrimitive) {
      throw failure(
        "invalid_ir",
        joinPath(path, "value"),
        "must be a finite JSON primitive other than -0",
      );
    }
    return { type: "literal", value: literal as string | number | boolean | null };
  }

  if (type === "ref") {
    const source = object.source;
    if (source === "input" || source === "item") {
      assertKnownKeys(object, ["type", "source", "path"], path);
      return {
        type: "ref",
        source,
        path: parsePath(object.path, joinPath(path, "path")),
      };
    }
    if (source === "call") {
      assertKnownKeys(object, ["type", "source", "callId", "path"], path);
      return {
        type: "ref",
        source: "call",
        callId: readIdentifier(object.callId, joinPath(path, "callId")),
        path: parsePath(object.path, joinPath(path, "path")),
      };
    }
    throw failure(
      "invalid_ir",
      joinPath(path, "source"),
      'must be "input", "item", or "call"',
    );
  }

  if (type === "object") {
    assertKnownKeys(object, ["type", "fields"], path);
    const fields = readRecord(object.fields, joinPath(path, "fields"));
    const keys = Object.keys(fields);
    if (keys.length > MAX_RECORD_FIELDS) {
      throw failure("resolver_limit_exceeded", path, "has too many fields");
    }
    const parsed: Record<string, SkillValueExpression> = Object.create(null);
    for (const key of keys) {
      readIdentifier(key, joinPath(path, "fields"));
      parsed[key] = parseValueExpression(
        fields[key],
        joinPath(joinPath(path, "fields"), key),
        depth + 1,
        state,
      );
    }
    return { type: "object", fields: parsed };
  }

  if (type === "array") {
    assertKnownKeys(object, ["type", "items"], path);
    const items = readArray(object.items, joinPath(path, "items"));
    if (items.length === 0) {
      throw failure(
        "invalid_ir",
        joinPath(path, "items"),
        "must not be empty; use a typed reference for dynamic collections",
      );
    }
    if (items.length > MAX_LITERAL_ARRAY_ITEMS) {
      throw failure("resolver_limit_exceeded", path, "has too many items");
    }
    return {
      type: "array",
      items: items.map((item, index) =>
        parseValueExpression(item, joinPath(joinPath(path, "items"), index), depth + 1, state),
      ),
    };
  }

  throw failure("invalid_ir", joinPath(path, "type"), "is not a supported value expression");
}

function parseCondition(
  value: unknown,
  path: string,
  depth: number,
  state: ParseState,
): SkillCondition {
  if (depth > state.limits.maxValueDepth) {
    throw failure("resolver_limit_exceeded", path, "condition is too deep");
  }
  const object = readRecord(value, path);
  const op = object.op;
  if (op === "compare") {
    assertKnownKeys(object, ["op", "cmp", "left", "right"], path);
    const cmp = object.cmp;
    if (
      typeof cmp !== "string" ||
      !COMPARISON_OPERATORS.includes(cmp as SkillComparisonOperator)
    ) {
      throw failure("invalid_ir", joinPath(path, "cmp"), "is not a supported comparison");
    }
    return {
      op: "compare",
      cmp: cmp as SkillComparisonOperator,
      left: parseValueExpression(object.left, joinPath(path, "left"), depth + 1, state),
      right: parseValueExpression(object.right, joinPath(path, "right"), depth + 1, state),
    };
  }
  if (op === "exists") {
    assertKnownKeys(object, ["op", "value"], path);
    const valueExpression = parseValueExpression(
      object.value,
      joinPath(path, "value"),
      depth + 1,
      state,
    );
    if (valueExpression.type !== "ref") {
      throw failure(
        "invalid_ir",
        joinPath(path, "value"),
        "exists requires a reference expression",
      );
    }
    return { op: "exists", value: valueExpression };
  }
  if (op === "not") {
    assertKnownKeys(object, ["op", "value"], path);
    return {
      op: "not",
      value: parseCondition(object.value, joinPath(path, "value"), depth + 1, state),
    };
  }
  if (op === "and" || op === "or") {
    assertKnownKeys(object, ["op", "values"], path);
    const values = readArray(object.values, joinPath(path, "values"));
    if (values.length < 2) {
      throw failure("invalid_ir", joinPath(path, "values"), "must contain at least two conditions");
    }
    if (values.length > state.limits.maxNodes) {
      throw failure("resolver_limit_exceeded", joinPath(path, "values"), "has too many conditions");
    }
    return {
      op,
      values: values.map((entry, index) =>
        parseCondition(entry, joinPath(joinPath(path, "values"), index), depth + 1, state),
      ),
    };
  }
  throw failure("invalid_ir", joinPath(path, "op"), "is not a supported condition");
}

function parseNode(
  value: unknown,
  path: string,
  depth: number,
  state: ParseState,
): SkillIrNode {
  if (depth > state.limits.maxDepth) {
    throw failure("resolver_limit_exceeded", path, "node tree is too deep");
  }
  state.nodeCount += 1;
  state.maxDepth = Math.max(state.maxDepth, depth);
  if (state.nodeCount > state.limits.maxNodes) {
    throw failure("resolver_limit_exceeded", path, "node count exceeds the limit");
  }

  const object = readRecord(value, path);
  const type = object.type;
  if (type === undefined || typeof type !== "string") {
    throw failure("invalid_ir", joinPath(path, "type"), "must be a string");
  }

  if (type === "sequence") {
    assertKnownKeys(object, ["type", "steps", "onError"], path);
    const steps = readArray(object.steps, joinPath(path, "steps"));
    if (steps.length === 0) {
      throw failure("invalid_ir", joinPath(path, "steps"), "must not be empty");
    }
    return {
      type: "sequence",
      steps: steps.map((step, index) =>
        parseNode(step, joinPath(joinPath(path, "steps"), index), depth + 1, state),
      ),
      ...(object.onError === undefined
        ? {}
        : { onError: readStopMode(object.onError, joinPath(path, "onError")) }),
    };
  }

  if (type === "call") {
    assertKnownKeys(object, ["type", "callId", "target", "inputs"], path);
    const callId = readIdentifier(object.callId, joinPath(path, "callId"));
    if (state.callIds.has(callId)) {
      throw failure("invalid_ir", joinPath(path, "callId"), "must be unique in the IR");
    }
    state.callIds.add(callId);
    state.callSites += 1;
    if (state.callSites > state.limits.maxCallSites) {
      throw failure("resolver_limit_exceeded", path, "call site count exceeds the limit");
    }
    let target: SkillRef;
    try {
      target = validateSkillRef(object.target, joinPath(path, "target"));
    } catch (error) {
      throw failure(
        "invalid_ir",
        joinPath(path, "target"),
        error instanceof Error ? error.message : String(error),
      );
    }
    const inputs = readRecord(object.inputs, joinPath(path, "inputs"));
    const keys = Object.keys(inputs);
    if (keys.length > MAX_RECORD_FIELDS) {
      throw failure("resolver_limit_exceeded", joinPath(path, "inputs"), "has too many fields");
    }
    const parsedInputs: Record<string, SkillValueExpression> = Object.create(null);
    for (const key of keys) {
      readIdentifier(key, joinPath(path, "inputs"));
      parsedInputs[key] = parseValueExpression(
        inputs[key],
        joinPath(joinPath(path, "inputs"), key),
        1,
        state,
      );
    }
    return { type: "call", callId, target, inputs: parsedInputs };
  }

  if (type === "if") {
    assertKnownKeys(
      object,
      ["type", "condition", "then", "else", "unknown", "onFalse", "onUnknown"],
      path,
    );
    return {
      type: "if",
      condition: parseCondition(object.condition, joinPath(path, "condition"), 1, state),
      then: parseNode(object.then, joinPath(path, "then"), depth + 1, state),
      ...(object.else === undefined
        ? {}
        : { else: parseNode(object.else, joinPath(path, "else"), depth + 1, state) }),
      ...(object.unknown === undefined
        ? {}
        : {
            unknown: parseNode(
              object.unknown,
              joinPath(path, "unknown"),
              depth + 1,
              state,
            ),
          }),
      ...(object.onFalse === undefined
        ? {}
        : { onFalse: readStopMode(object.onFalse, joinPath(path, "onFalse")) }),
      ...(object.onUnknown === undefined
        ? {}
        : {
            onUnknown: readStopMode(
              object.onUnknown,
              joinPath(path, "onUnknown"),
            ),
          }),
    };
  }

  if (type === "foreach") {
    assertKnownKeys(
      object,
      ["type", "over", "itemAs", "maxItems", "body"],
      path,
    );
    const over = parseValueExpression(object.over, joinPath(path, "over"), 1, state);
    if (over.type !== "ref") {
      throw failure(
        "invalid_ir",
        joinPath(path, "over"),
        "foreach collection must be a typed reference",
      );
    }
    return {
      type: "foreach",
      over,
      itemAs: readIdentifier(object.itemAs, joinPath(path, "itemAs")),
      maxItems: readPositiveInteger(
        object.maxItems,
        joinPath(path, "maxItems"),
        state.limits.maxForeachItems,
      ),
      body: parseNode(object.body, joinPath(path, "body"), depth + 1, state),
    };
  }

  if (type === "repeat") {
    assertKnownKeys(
      object,
      ["type", "maxIterations", "body", "until"],
      path,
    );
    return {
      type: "repeat",
      maxIterations: readPositiveInteger(
        object.maxIterations,
        joinPath(path, "maxIterations"),
        state.limits.maxRepeatIterations,
      ),
      body: parseNode(object.body, joinPath(path, "body"), depth + 1, state),
      ...(object.until === undefined
        ? {}
        : {
            until: parseCondition(
              object.until,
              joinPath(path, "until"),
              1,
              state,
            ),
          }),
    };
  }

  throw failure(
    "unsupported_ir_node",
    joinPath(path, "type"),
    `node type ${type} is not supported by schema ${SKILL_IR_SCHEMA_VERSION}`,
  );
}

function parseDocument(
  value: unknown,
  limits: ResolvedSkillIrLimits,
): SkillIrParseResult {
  const object = readRecord(value, "ir");
  assertKnownKeys(
    object,
    ["format", "schemaVersion", "inputSchema", "root", "outputs"],
    "ir",
  );
  if (object.format !== SKILL_IR_FORMAT) {
    throw failure(
      "unsupported_ir_format",
      "ir.format",
      `must be "${SKILL_IR_FORMAT}"`,
    );
  }
  if (object.schemaVersion !== SKILL_IR_SCHEMA_VERSION) {
    throw failure(
      "unsupported_ir_format",
      "ir.schemaVersion",
      `must be ${SKILL_IR_SCHEMA_VERSION}`,
    );
  }
  let inputSchema: SkillIrDocument["inputSchema"];
  if (object.inputSchema !== undefined) {
    const parsedSchema = readSkillDataSchema(
      object.inputSchema,
      "ir.inputSchema",
    );
    if (parsedSchema.type !== "object") {
      throw failure(
        "invalid_ir",
        "ir.inputSchema.type",
        'must be "object"',
      );
    }
    inputSchema = parsedSchema;
  }
  const state: ParseState = {
    limits,
    callIds: new Set(),
    nodeCount: 0,
    maxDepth: 0,
    callSites: 0,
  };
  const root = parseNode(object.root, "ir.root", 0, state);
  const outputs = readRecord(object.outputs, "ir.outputs");
  const outputKeys = Object.keys(outputs);
  if (outputKeys.length > limits.maxOutputs) {
    throw failure("resolver_limit_exceeded", "ir.outputs", "has too many outputs");
  }
  const parsedOutputs: Record<string, SkillValueExpression> = Object.create(null);
  for (const key of outputKeys) {
    readIdentifier(key, "ir.outputs");
    parsedOutputs[key] = parseValueExpression(
      outputs[key],
      joinPath("ir.outputs", key),
      1,
      state,
    );
  }
  const document: SkillIrDocument = deepFreeze({
    format: SKILL_IR_FORMAT,
    schemaVersion: SKILL_IR_SCHEMA_VERSION,
    ...(inputSchema === undefined ? {} : { inputSchema }),
    root,
    outputs: parsedOutputs,
  });
  return {
    ok: true,
    document,
    nodeCount: state.nodeCount,
    maxDepth: state.maxDepth,
    callSites: state.callSites,
  };
}

/**
 * Parse one artifact body. Returns a stable failure rather than throwing for
 * invalid IR; invalid parser limits are a trusted configuration error and are
 * also returned as a failure.
 */
export function parseSkillIr(
  content: string,
  limits?: SkillIrLimits,
): SkillIrParseResult {
  try {
    const resolved = resolveLimits(limits);
    if (typeof content !== "string") {
      throw failure("invalid_input", "artifact.content", "must be a string");
    }
    if (Buffer.byteLength(content, "utf8") > resolved.maxBytes) {
      throw failure(
        "resolver_limit_exceeded",
        "artifact.content",
        "artifact body exceeds the byte limit",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw failure("invalid_ir", "artifact.content", "must be valid JSON");
    }
    return parseDocument(parsed, resolved);
  } catch (error) {
    if (error instanceof SkillValidationFailure) {
      const diagnosed = (error as SkillValidationFailure).diagnostic();
      return { ok: false, diagnostics: [diagnosed] };
    }
    return {
      ok: false,
      diagnostics: [
        {
          code: "validation_unavailable",
          severity: "error",
          path: "artifact.content",
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

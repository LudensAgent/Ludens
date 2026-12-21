/**
 * `reflex__design` — isolated asynchronous Reflex IR Compiler Subagent.
 *
 * The Main Agent delegates a natural-language tactical reaction intent; this
 * subagent compiles it into 1..4 static, bounded, type-checked L6.3 IR
 * standing orders (or returns `cannot_fulfill` when required prerequisites or
 * events are absent). Static event schemas and skill contracts live in the
 * subagent's system prompt for high cross-call KV-cache reuse.
 *
 * Autonomy & safety invariants:
 * - Only runs when explicitly invoked by the Main Agent (`origin: "agent_tool"`).
 * - Never executes game actions, edits goals/workspaces, or fabricates a
 *   substitute strategy when prerequisites are missing.
 * - Every compiled order passes Event Schema validation, L6.3 `parseSkillIr`,
 *   L6.3 `validateIrDocument` against authoritative contracts, and semantic
 *   consistency checks before atomic persistence via `ReflexStore.replaceOrders`.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import type {
  SkillCondition,
  SkillIrDocument,
  SkillIrNode,
  SkillValueExpression,
} from "@ludensagent/capabilities/ir/types";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import type {
  ContractDefinition,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";
import {
  validateIrDocument,
  type SkillCallContract,
} from "@ludensagent/capabilities/validation/validator";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
} from "@ludensagent/core/events";
import {
  errorMessage,
  type MindMessage,
  type ReasoningRequest,
  type SessionId,
} from "@ludensagent/core/protocol";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { RegisteredTool, ToolHandlerResult } from "@ludensagent/core/tools";

import type {
  ReflexDesignDomainSpec,
  ReflexEventSchemaDeclaration,
} from "@ludensagent/composition/adapter-module";
import type { OfflineTimeInterval } from "@ludensagent/composition/goal-progress";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import { assertSafePathSegment } from "@ludensagent/composition/path-segments";
import {
  REFLEX_TOOL_NAMES,
  isStandingOrderActive,
  standingOrderSkillLabel,
  validateConditions,
  type ReflexCondition,
  type ReflexObjectSchema,
  type ReflexStore,
  type StandingOrder,
} from "@ludensagent/composition/reflex";

export const REFLEX_DESIGN_TOOL_NAME = REFLEX_TOOL_NAMES.design;
export const REFLEX_DESIGN_EVENT_SOURCE_ID = "composition:reflex_design";
const REFLEX_DESIGN_EVENT_SOURCE_EPOCH = "1";
export const REFLEX_DESIGN_OPERATIONS = ["start", "status", "list", "cancel"] as const;
export type ReflexDesignOperation = (typeof REFLEX_DESIGN_OPERATIONS)[number];

export type ReflexDesignJobStatus =
  | "running"
  | "completed"
  | "cannot_fulfill"
  | "failed"
  | "cancelled";

export interface ReflexDesignSkillContract {
  readonly ref: SkillRef;
  readonly description: string;
  readonly readOnly: boolean;
  readonly inputContract: ContractDefinition;
  readonly outputContract: ContractDefinition;
}

export interface ReflexDesignJobRecord {
  readonly jobId: string;
  readonly sessionId: string;
  readonly intent: string;
  readonly status: ReflexDesignJobStatus;
  readonly attempts: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly summary?: string;
  readonly mountedOrderIds?: readonly string[];
  readonly reusedOrderIds?: readonly string[];
  readonly replacedOrderIds?: readonly string[];
  readonly missingFacts?: readonly string[];
  readonly errorMessage?: string;
}

export interface ReflexDesignJobStore {
  list(sessionKey: string): Promise<readonly ReflexDesignJobRecord[]>;
  save(sessionKey: string, jobs: readonly ReflexDesignJobRecord[]): Promise<void>;
}

export interface FileReflexDesignJobStoreOptions {
  readonly dataDir: string;
}

const VALID_JOB_STATUSES = new Set<string>([
  "running",
  "completed",
  "cannot_fulfill",
  "failed",
  "cancelled",
]);

function isReflexDesignJobRecord(value: unknown): value is ReflexDesignJobRecord {
  if (!isRecord(value)) return false;
  return (
    typeof value.jobId === "string" &&
    value.jobId.length > 0 &&
    typeof value.sessionId === "string" &&
    value.sessionId.length > 0 &&
    typeof value.intent === "string" &&
    typeof value.status === "string" &&
    VALID_JOB_STATUSES.has(value.status) &&
    typeof value.attempts === "number" &&
    Number.isFinite(value.attempts) &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt)
  );
}

/**
 * Durable file-backed store for `reflex__design` subagent jobs under
 * `<dataDir>/sessions/<sessionKey>/reflex-design-jobs.json`.
 */
export function createFileReflexDesignJobStore(
  options: FileReflexDesignJobStoreOptions,
): ReflexDesignJobStore {
  const queue = createSerialQueue();
  const filePathFor = (sessionKey: string): string => {
    assertSafePathSegment("sessionKey", sessionKey);
    return join(options.dataDir, "sessions", sessionKey, "reflex-design-jobs.json");
  };
  return {
    list(sessionKey) {
      return queue.serialize(async () => {
        const raw = await readJsonFile(filePathFor(sessionKey));
        if (raw === null || !Array.isArray(raw)) return [];
        return raw.filter(isReflexDesignJobRecord).slice(-MAX_STORED_JOBS);
      });
    },
    save(sessionKey, jobs) {
      return queue.serialize(async () => {
        const bounded = jobs.slice(-MAX_STORED_JOBS);
        await writeJsonAtomic(filePathFor(sessionKey), bounded);
      });
    },
  };
}

export interface ReflexDesignSubagentOptions {
  readonly model: ModelProvider;
  readonly modelName: string;
  readonly reasoning?: ReasoningRequest;
  readonly store: ReflexStore;
  readonly sessionKey: string;
  /** Optional durable persistence for `reflex__design` job records across restarts. */
  readonly jobStore?: ReflexDesignJobStore;
  readonly domain?: ReflexDesignDomainSpec;
  /** Returns authoritative contracts for base and active derived Skills. */
  readonly listSkillContracts: () =>
    | readonly ReflexDesignSkillContract[]
    | Promise<readonly ReflexDesignSkillContract[]>;
  /** Optional read-only live equipment/inventory snapshot for prerequisite checks. */
  readonly readEquipmentSummary?: () => string | undefined | Promise<string | undefined>;
  readonly defaultCooldownSeconds?: number;
  readonly maxAttempts?: number;
  readonly maxDurationMs?: number;
  readonly maxOutputTokens?: number;
  readonly clock?: () => number;
  /** Offline and paused intervals excluded from standing-order TTL calculations. */
  readonly readUnobservedIntervals?: () => readonly OfflineTimeInterval[] | undefined;
  readonly generateId?: () => string;
  readonly onJobCompleted?: (record: ReflexDesignJobRecord) => void;
  readonly onOrdersMounted?: () => void | Promise<void>;
}

export interface ReflexDesignSubagentHandle {
  readonly tool: RegisteredTool;
  readJobs(sessionId: string): readonly ReflexDesignJobRecord[];
  /** Loads persisted jobs and marks interrupted prior-process `running` jobs as failed. */
  reconcileDisconnected(): Promise<void>;
  dispose(): Promise<void>;
}

const MAX_INTENT_CHARS = 1_500;
const MAX_ORDERS_PER_DESIGN = 4;
const MAX_REUSABLE_CANDIDATES = 8;
const MAX_LITERAL_SUMMARY_CHARS = 180;
const MAX_STORED_JOBS = 32;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_DURATION_MS = 90_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_000;
const MAX_LENGTH_RETRY_OUTPUT_TOKENS = 16_000;
const MAX_SKILL_DESCRIPTION_CHARS = 220;
const RECENT_TAIL_WINDOW_MS = 5 * 60_000;
const REFLEX_IR_LIMITS = {
  maxNodes: 32,
  maxDepth: 6,
  maxCallSites: 8,
} as const;
const REFLEX_OUTPUT_SCHEMA: ReflexObjectSchema = {
  type: "object",
  fields: { ok: { type: "boolean" } },
  optional: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: string, maxChars: number): string {
  return value.length <= maxChars
    ? value
    : `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

function stripTrailingJsonCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next]!)) next += 1;
      if (text[next] === "}" || text[next] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

class JsonSyntaxDiagnosticError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonSyntaxDiagnosticError";
  }
}

function lineAndColumnAt(text: string, index: number): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, Math.min(text.length, index));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

function formatJsonErrorSnippet(text: string, index: number, radius = 60): string {
  const clamped = Math.max(0, Math.min(text.length, index));
  const start = Math.max(0, clamped - radius);
  const end = Math.min(text.length, clamped + radius);
  const before = text.slice(start, clamped).replace(/\r?\n/g, "\\n");
  const after = text.slice(clamped, end).replace(/\r?\n/g, "\\n");
  const leftEllipsis = start > 0 ? "..." : "";
  const rightEllipsis = end < text.length ? "..." : "";
  return `${leftEllipsis}${before} <<< HERE >>> ${after}${rightEllipsis}`;
}

function extractSingleJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new JsonSyntaxDiagnosticError("model returned empty content");
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced !== null ? fenced[1]!.trim() : trimmed;
  const first = candidate.indexOf("{");
  if (first < 0) {
    throw new JsonSyntaxDiagnosticError("model output did not contain a JSON object");
  }
  const stack: ("{" | "[")[] = [];
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = first; i < candidate.length; i += 1) {
    const ch = candidate[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
      continue;
    }
    if (ch === "}") {
      const top = stack.at(-1);
      if (top === "{") {
        stack.pop();
        if (stack.length === 0) {
          end = i;
          break;
        }
        continue;
      }
      const { line, column } = lineAndColumnAt(candidate, i);
      const snippet = formatJsonErrorSnippet(candidate, i);
      throw new JsonSyntaxDiagnosticError(
        `Unexpected '}' at line ${line} column ${column} while inside an open '[' array — you have an extra '}' (remove the extra '}' before ']'). Context: ${snippet}`,
      );
    }
    if (ch === "]") {
      const top = stack.at(-1);
      if (top === "[") {
        stack.pop();
        continue;
      }
      const { line, column } = lineAndColumnAt(candidate, i);
      const snippet = formatJsonErrorSnippet(candidate, i);
      throw new JsonSyntaxDiagnosticError(
        `Unexpected ']' at line ${line} column ${column} while inside an open '{' object — missing '}' before ']' (or extra ']'). Context: ${snippet}`,
      );
    }
  }
  if (end < first) {
    const { line, column } = lineAndColumnAt(candidate, candidate.length);
    const missingClosers = [...stack]
      .reverse()
      .map((opener) => (opener === "{" ? "}" : "]"))
      .join("");
    const snippet = formatJsonErrorSnippet(candidate, candidate.length);
    throw new JsonSyntaxDiagnosticError(
      `Incomplete JSON object at EOF (line ${line} column ${column}): ${stack.length} unclosed delimiter(s), expected "${missingClosers}". Context: ${snippet}`,
    );
  }
  const slice = candidate.slice(first, end + 1);
  try {
    return JSON.parse(slice);
  } catch (error) {
    const cleaned = stripTrailingJsonCommas(slice);
    if (cleaned !== slice) {
      try {
        return JSON.parse(cleaned);
      } catch {
        // Fall through to diagnose the original parse error position cleanly.
      }
    }
    const rawMsg = errorMessage(error);
    const posMatch = /position\s+(\d+)/i.exec(rawMsg);
    if (posMatch !== null) {
      const pos = Number(posMatch[1]);
      const { line, column } = lineAndColumnAt(slice, pos);
      const snippet = formatJsonErrorSnippet(slice, pos);
      throw new JsonSyntaxDiagnosticError(
        `${rawMsg} (line ${line} column ${column}). Context: ${snippet}`,
      );
    }
    throw new JsonSyntaxDiagnosticError(rawMsg);
  }
}

function wrapEventSignalSchema(
  payloadSchema: ReflexObjectSchema,
): ReflexObjectSchema {
  return {
    type: "object",
    fields: {
      type: { type: "string" },
      source: { type: "string" },
      category: { type: "string" },
      urgency: { type: "string", enum: ["low", "normal", "high", "critical"] },
      summary: { type: "string" },
      timestamp: { type: "number" },
      coalesceKey: { type: "string" },
      payload: { ...payloadSchema, additional: true },
    },
    optional: ["coalesceKey"],
  };
}

function resolveSchemaAtPath(
  schema: SkillDataSchema,
  segments: readonly string[],
): SkillDataSchema | undefined {
  let current: SkillDataSchema = schema;
  for (const seg of segments) {
    if (current.type !== "object" || !(seg in current.fields)) {
      return undefined;
    }
    current = current.fields[seg]!;
  }
  return current;
}

function desugarExpression(value: unknown, path: string): SkillValueExpression {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return { type: "literal", value };
  }
  if (Array.isArray(value)) {
    return {
      type: "array",
      items: value.map((item, idx) => desugarExpression(item, `${path}[${idx}]`)),
    };
  }
  if (!isRecord(value)) {
    throw new Error(`${path}: unsupported expression value`);
  }
  const keys = Object.keys(value);
  if ("$event" in value) {
    if (
      keys.length !== 1 ||
      typeof value.$event !== "string" ||
      value.$event.trim().length === 0
    ) {
      throw new Error(
        `${path}.$event must be a non-empty dotted path with no sibling keys`,
      );
    }
    return { type: "ref", source: "input", path: value.$event.split(".") };
  }
  if ("$from" in value) {
    if (keys.length !== 1 || !isRecord(value.$from)) {
      throw new Error(
        `${path}.$from must be { step, path } with no sibling keys`,
      );
    }
    if (
      typeof value.$from.step !== "string" ||
      value.$from.step.length === 0 ||
      typeof value.$from.path !== "string" ||
      value.$from.path.length === 0
    ) {
      throw new Error(`${path}.$from requires non-empty string step and path`);
    }
    return {
      type: "ref",
      source: "call",
      callId: value.$from.step,
      path: value.$from.path.split("."),
    };
  }
  const fields: Record<string, SkillValueExpression> = {};
  for (const [k, v] of Object.entries(value)) {
    fields[k] = desugarExpression(v, `${path}.${k}`);
  }
  return { type: "object", fields };
}

const IR_COMPARE_OPS = new Set(["eq", "neq", "lt", "lte", "gt", "gte"]);

function desugarCondition(raw: unknown, path: string): SkillCondition {
  if (!isRecord(raw) || typeof raw.op !== "string") {
    throw new Error(`${path}: condition must be an object with op`);
  }
  if (raw.op === "exists") {
    return { op: "exists", value: desugarExpression(raw.value, `${path}.value`) };
  }
  if (raw.op === "not") {
    return { op: "not", value: desugarCondition(raw.value, `${path}.value`) };
  }
  if (raw.op === "and" || raw.op === "or") {
    if (!Array.isArray(raw.values) || raw.values.length < 2) {
      throw new Error(`${path}.values must contain at least 2 conditions`);
    }
    return {
      op: raw.op,
      values: raw.values.map((entry, idx) =>
        desugarCondition(entry, `${path}.values[${idx}]`),
      ),
    };
  }
  if (raw.op === "compare") {
    if (typeof raw.cmp !== "string" || !IR_COMPARE_OPS.has(raw.cmp)) {
      throw new Error(
        `${path}.cmp must be one of eq, neq, lt, lte, gt, gte`,
      );
    }
    return {
      op: "compare",
      cmp: raw.cmp as "eq" | "neq" | "lt" | "lte" | "gt" | "gte",
      left: desugarExpression(raw.left, `${path}.left`),
      right: desugarExpression(raw.right, `${path}.right`),
    };
  }
  throw new Error(
    `${path}.op "${raw.op}" is unsupported (use compare, exists, not, and, or)`,
  );
}

function desugarNode(
  raw: unknown,
  path: string,
  skillsById: ReadonlyMap<string, ReflexDesignSkillContract>,
  usedSkills: Set<string>,
): SkillIrNode {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    throw new Error(`${path}: node must be an object with type (call | sequence | if)`);
  }
  if (raw.type === "call") {
    if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
      throw new Error(`${path}.id must be a non-empty string`);
    }
    if (typeof raw.skill !== "string" || !skillsById.has(raw.skill)) {
      throw new Error(
        `${path}.skill "${String(raw.skill)}" is not an authorized available Skill`,
      );
    }
    if (!isRecord(raw.inputs)) {
      throw new Error(`${path}.inputs must be an object`);
    }
    const target = skillsById.get(raw.skill)!;
    usedSkills.add(raw.skill);
    const inputs: Record<string, SkillValueExpression> = {};
    for (const [k, v] of Object.entries(raw.inputs)) {
      inputs[k] = desugarExpression(v, `${path}.inputs.${k}`);
    }
    return {
      type: "call",
      callId: raw.id,
      target: target.ref,
      inputs,
    };
  }
  if (raw.type === "sequence") {
    if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
      throw new Error(`${path}.steps must be a non-empty array`);
    }
    return {
      type: "sequence",
      steps: raw.steps.map((step, idx) =>
        desugarNode(step, `${path}.steps[${idx}]`, skillsById, usedSkills),
      ),
    };
  }
  if (raw.type === "if") {
    const onFalse = raw.onFalse;
    const onUnknown = raw.onUnknown;
    if (onFalse !== undefined && onFalse !== "continue" && onFalse !== "stop") {
      throw new Error(`${path}.onFalse must be "continue" or "stop"`);
    }
    if (onUnknown !== undefined && onUnknown !== "continue" && onUnknown !== "stop") {
      throw new Error(`${path}.onUnknown must be "continue" or "stop"`);
    }
    return {
      type: "if",
      condition: desugarCondition(raw.condition, `${path}.condition`),
      then: desugarNode(raw.then, `${path}.then`, skillsById, usedSkills),
      ...(raw.else === undefined
        ? {}
        : { else: desugarNode(raw.else, `${path}.else`, skillsById, usedSkills) }),
      ...(onFalse === undefined ? {} : { onFalse }),
      ...(onUnknown === undefined ? {} : { onUnknown }),
    };
  }
  throw new Error(
    `${path}.type "${raw.type}" is not supported in reflex IR (use call, sequence, if)`,
  );
}

function conditionReferencesInputPath(
  condition: SkillCondition,
  expectedPath: readonly string[],
): boolean {
  const exprMatches = (expr: SkillValueExpression): boolean =>
    expr.type === "ref" &&
    expr.source === "input" &&
    expr.path.length === expectedPath.length &&
    expr.path.every((seg, idx) => seg === expectedPath[idx]);
  switch (condition.op) {
    case "exists":
      return exprMatches(condition.value);
    case "compare":
      return exprMatches(condition.left) || exprMatches(condition.right);
    case "not":
      return conditionReferencesInputPath(condition.value, expectedPath);
    case "and":
    case "or":
      return condition.values.some((child) =>
        conditionReferencesInputPath(child, expectedPath),
      );
  }
}

/**
 * Semantic consistency check: when a call passes a static literal `expectedName`
 * on an event whose payload declares `entityName`, require either a top-level
 * condition or an enclosing `if` guard on `payload.entityName`.
 */
function checkExpectedNameConsistency(
  node: SkillIrNode,
  eventHasEntityName: boolean,
  guardedByEntityName: boolean,
  path: string,
): void {
  if (!eventHasEntityName) return;
  switch (node.type) {
    case "call": {
      const expected = node.inputs.expectedName;
      if (
        expected?.type === "literal" &&
        typeof expected.value === "string" &&
        !guardedByEntityName
      ) {
        throw new Error(
          `${path}.inputs.expectedName="${expected.value}" requires filtering payload.entityName in top-level conditions or an enclosing if condition so other entities do not trigger a mismatched call`,
        );
      }
      return;
    }
    case "sequence":
      node.steps.forEach((step, idx) =>
        checkExpectedNameConsistency(
          step,
          eventHasEntityName,
          guardedByEntityName,
          `${path}.steps[${idx}]`,
        ),
      );
      return;
    case "if": {
      const thenGuarded =
        guardedByEntityName ||
        conditionReferencesInputPath(node.condition, ["payload", "entityName"]);
      checkExpectedNameConsistency(node.then, eventHasEntityName, thenGuarded, `${path}.then`);
      if (node.else !== undefined) {
        // The else branch is the negation of node.condition; only an enclosing
        // entityName guard remains valid there.
        checkExpectedNameConsistency(
          node.else,
          eventHasEntityName,
          guardedByEntityName,
          `${path}.else`,
        );
      }
      if (node.unknown !== undefined) {
        checkExpectedNameConsistency(
          node.unknown,
          eventHasEntityName,
          guardedByEntityName,
          `${path}.unknown`,
        );
      }
      return;
    }
    case "foreach":
    case "repeat":
      checkExpectedNameConsistency(
        node.body,
        eventHasEntityName,
        guardedByEntityName,
        `${path}.body`,
      );
  }
}

function extractStaticLiteral(expr: SkillValueExpression): unknown {
  switch (expr.type) {
    case "literal":
      return expr.value;
    case "object": {
      const out: Record<string, unknown> = {};
      let count = 0;
      for (const [k, v] of Object.entries(expr.fields)) {
        const val = extractStaticLiteral(v);
        if (val !== undefined) {
          out[k] = val;
          count += 1;
        }
      }
      return count > 0 ? out : undefined;
    }
    case "array": {
      const items = expr.items
        .map(extractStaticLiteral)
        .filter((item) => item !== undefined);
      return items.length > 0 ? items : undefined;
    }
    case "ref":
      return undefined;
  }
}

function collectCallLiteralInputs(
  node: SkillIrNode,
  out: Record<string, Record<string, unknown>>,
): void {
  switch (node.type) {
    case "call": {
      const literals: Record<string, unknown> = {};
      let count = 0;
      for (const [k, v] of Object.entries(node.inputs)) {
        const val = extractStaticLiteral(v);
        if (val !== undefined) {
          literals[k] = val;
          count += 1;
        }
      }
      if (count > 0) {
        out[node.callId] = literals;
      }
      return;
    }
    case "sequence":
      for (const step of node.steps) {
        collectCallLiteralInputs(step, out);
      }
      return;
    case "if":
      collectCallLiteralInputs(node.then, out);
      if (node.else !== undefined) collectCallLiteralInputs(node.else, out);
      if (node.unknown !== undefined) collectCallLiteralInputs(node.unknown, out);
      return;
    case "foreach":
    case "repeat":
      collectCallLiteralInputs(node.body, out);
      return;
  }
}

function summarizeIrLiteralInputs(root: SkillIrNode | undefined): string | undefined {
  if (root === undefined) return undefined;
  const collected: Record<string, Record<string, unknown>> = {};
  collectCallLiteralInputs(root, collected);
  if (Object.keys(collected).length === 0) return undefined;
  return boundedText(JSON.stringify(collected), MAX_LITERAL_SUMMARY_CHARS);
}

function rebindIrProgramSkillTargets(
  node: SkillIrNode,
  skillsById: ReadonlyMap<string, ReflexDesignSkillContract>,
  usedSkills: Set<string>,
  path: string,
): SkillIrNode {
  switch (node.type) {
    case "call": {
      const skill = skillsById.get(node.target.skillId);
      if (skill === undefined) {
        throw new Error(
          `${path}: reused order references unavailable skill "${node.target.skillId}"; compile a fresh order in "orders" instead`,
        );
      }
      usedSkills.add(skill.ref.skillId);
      return {
        ...node,
        target: skill.ref,
      };
    }
    case "sequence":
      return {
        ...node,
        steps: node.steps.map((step, index) =>
          rebindIrProgramSkillTargets(step, skillsById, usedSkills, `${path}.steps[${index}]`),
        ),
      };
    case "if":
      return {
        ...node,
        then: rebindIrProgramSkillTargets(node.then, skillsById, usedSkills, `${path}.then`),
        ...(node.else === undefined
          ? {}
          : {
              else: rebindIrProgramSkillTargets(
                node.else,
                skillsById,
                usedSkills,
                `${path}.else`,
              ),
            }),
        ...(node.unknown === undefined
          ? {}
          : {
              unknown: rebindIrProgramSkillTargets(
                node.unknown,
                skillsById,
                usedSkills,
                `${path}.unknown`,
              ),
            }),
      };
    case "foreach":
    case "repeat":
      return {
        ...node,
        body: rebindIrProgramSkillTargets(node.body, skillsById, usedSkills, `${path}.body`),
      };
  }
}

function selectReusableOrders(
  allStoredOrders: readonly StandingOrder[],
  activeOrderIds: ReadonlySet<string>,
): readonly StandingOrder[] {
  const eligible = allStoredOrders.filter(
    (order) =>
      !activeOrderIds.has(order.id) &&
      order.program !== undefined &&
      (order.rejectedCount ?? 0) === 0,
  );
  const sorted = [...eligible].sort((a, b) => {
    const aProven = a.triggerCount > 0 ? 1 : 0;
    const bProven = b.triggerCount > 0 ? 1 : 0;
    if (aProven !== bProven) return bProven - aProven;
    const aRecent = a.lastTriggeredAt ?? a.createdAt;
    const bRecent = b.lastTriggeredAt ?? b.createdAt;
    if (aRecent !== bRecent) return bRecent - aRecent;
    return b.createdAt - a.createdAt;
  });
  const deduped: StandingOrder[] = [];
  const seenKeys = new Set<string>();
  for (const order of sorted) {
    const key = `${order.eventType}|${standingOrderSkillLabel(order)}|${order.note ?? ""}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(order);
    if (deduped.length >= MAX_REUSABLE_CANDIDATES) break;
  }
  return deduped;
}

function validateTimingInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number | string {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    return `${label} must be an integer between ${min} and ${max}`;
  }
  return value;
}

interface ReflexDesignOverrides {
  readonly expiresInSeconds?: number;
  readonly maxTriggers?: number;
  readonly cooldownSeconds?: number;
}

type CompiledReflexDesignResult =
  | {
      readonly status: "cannot_fulfill";
      readonly reason: string;
      readonly missingFacts: readonly string[];
    }
  | {
      readonly status: "ok";
      readonly summary: string;
      readonly replacesOrderIds: readonly string[];
      readonly reusedOrderIds: readonly string[];
      readonly orders: readonly StandingOrder[];
    };

function validateAndPackageOrderProgram(input: {
  readonly path: string;
  readonly eventType: string;
  readonly eventDecl: ReflexEventSchemaDeclaration;
  readonly rawConditions: unknown;
  readonly rootNode: SkillIrNode;
  readonly usedSkills: ReadonlySet<string>;
  readonly skillsById: ReadonlyMap<string, ReflexDesignSkillContract>;
}): {
  readonly conditions: readonly ReflexCondition[];
  readonly signalSchema: ReflexObjectSchema;
  readonly document: SkillIrDocument;
} {
  const { path: p, eventType, eventDecl, rawConditions, rootNode, usedSkills, skillsById } = input;
  const signalSchema = wrapEventSignalSchema(eventDecl.payloadSchema);
  const conditions: readonly ReflexCondition[] = validateConditions(rawConditions);
  for (let c = 0; c < conditions.length; c += 1) {
    const cond = conditions[c]!;
    const resolvedField = resolveSchemaAtPath(signalSchema, cond.field.split("."));
    if (resolvedField === undefined) {
      throw new Error(
        `${p}.conditions[${c}].field "${cond.field}" does not exist on event "${eventType}"`,
      );
    }
    if ((cond.op === "lt" || cond.op === "gt") && resolvedField.type !== "number") {
      throw new Error(
        `${p}.conditions[${c}]: operator "${cond.op}" requires a numeric field, but "${cond.field}" is ${resolvedField.type}`,
      );
    }
  }

  const rawIrDoc: SkillIrDocument = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    inputSchema: signalSchema,
    root: rootNode,
    outputs: { ok: { type: "literal", value: true } },
  };

  const parsed = parseSkillIr(JSON.stringify(rawIrDoc), REFLEX_IR_LIMITS);
  if (!parsed.ok) {
    const diag = parsed.diagnostics
      .map((d) => `${d.path}: ${d.message}`)
      .join("; ");
    throw new Error(`${p}.program failed L6.3 IR parse: ${diag}`);
  }

  const callContracts = new Map<string, SkillCallContract>();
  for (const skillId of usedSkills) {
    const skill = skillsById.get(skillId)!;
    callContracts.set(skillRefKey(skill.ref), {
      input: skill.inputContract,
      output: skill.outputContract,
    });
  }

  try {
    validateIrDocument({
      document: parsed.document,
      input: signalSchema,
      output: REFLEX_OUTPUT_SCHEMA,
      callContracts,
    });
  } catch (error) {
    const details =
      error instanceof SkillValidationFailure
        ? `${error.path}: ${error.message}`
        : errorMessage(error);
    throw new Error(
      `${p}.program failed L6.3 static contract/dataflow validation: ${details}`,
    );
  }

  const eventHasEntityName = "entityName" in eventDecl.payloadSchema.fields;
  const topLevelGuardsEntityName = conditions.some(
    (cond) => cond.field === "payload.entityName",
  );
  checkExpectedNameConsistency(
    parsed.document.root,
    eventHasEntityName,
    topLevelGuardsEntityName,
    `${p}.program`,
  );

  return { conditions, signalSchema, document: parsed.document };
}

function compileDesignResponse(input: {
  readonly raw: unknown;
  readonly eventsByType: ReadonlyMap<string, ReflexEventSchemaDeclaration>;
  readonly skillsById: ReadonlyMap<string, ReflexDesignSkillContract>;
  readonly existingOrderIds: ReadonlySet<string>;
  readonly reusableById: ReadonlyMap<string, StandingOrder>;
  readonly overrides: ReflexDesignOverrides;
  readonly defaultCooldownSeconds: number;
  readonly now: number;
  readonly generateOrderId: () => string;
}): CompiledReflexDesignResult {
  const {
    raw,
    eventsByType,
    skillsById,
    existingOrderIds,
    reusableById,
    overrides,
    now,
  } = input;
  if (!isRecord(raw)) {
    throw new Error("response must be a JSON object");
  }
  if (raw.status === "cannot_fulfill") {
    if (typeof raw.reason !== "string" || raw.reason.trim().length === 0) {
      throw new Error("cannot_fulfill response requires a non-empty reason");
    }
    const missingFacts = Array.isArray(raw.missingFacts)
      ? raw.missingFacts.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    return {
      status: "cannot_fulfill",
      reason: raw.reason.trim(),
      missingFacts,
    };
  }
  if (raw.status !== "ok") {
    throw new Error('status must be "ok" or "cannot_fulfill"');
  }
  const summary =
    typeof raw.summary === "string" && raw.summary.trim().length > 0
      ? raw.summary.trim()
      : "Compiled standing reflex order(s).";
  const replacesOrderIds: string[] = [];
  if (raw.replacesOrderIds !== undefined) {
    if (!Array.isArray(raw.replacesOrderIds)) {
      throw new Error("replacesOrderIds must be an array of order IDs");
    }
    for (const id of raw.replacesOrderIds) {
      if (typeof id !== "string" || !existingOrderIds.has(id)) {
        throw new Error(`replacesOrderIds references unknown order "${String(id)}"`);
      }
      if (!replacesOrderIds.includes(id)) {
        replacesOrderIds.push(id);
      }
    }
  }

  if (raw.reuse !== undefined && !Array.isArray(raw.reuse)) {
    throw new Error("reuse must be an array of reusable order entries");
  }
  if (raw.orders !== undefined && !Array.isArray(raw.orders)) {
    throw new Error("orders must be an array of standing orders");
  }
  const rawReuse = (raw.reuse as unknown[] | undefined) ?? [];
  const rawOrders = (raw.orders as unknown[] | undefined) ?? [];
  const totalCount = rawReuse.length + rawOrders.length;
  if (totalCount === 0 || totalCount > MAX_ORDERS_PER_DESIGN) {
    throw new Error(
      `reuse + orders must contain 1..${MAX_ORDERS_PER_DESIGN} standing orders`,
    );
  }

  const seenEventTypes = new Set<string>();
  const seenReusedIds = new Set<string>();
  const reusedOrderIds: string[] = [];
  const compiledOrders: StandingOrder[] = [];

  for (let i = 0; i < rawReuse.length; i += 1) {
    const entry = rawReuse[i];
    const p = `reuse[${i}]`;
    if (!isRecord(entry)) {
      throw new Error(`${p} must be an object`);
    }
    const sourceId = typeof entry.sourceId === "string" ? entry.sourceId.trim() : "";
    const sourceOrder = reusableById.get(sourceId);
    if (sourceId.length === 0 || sourceOrder === undefined || sourceOrder.program === undefined) {
      throw new Error(
        `${p}.sourceId "${String(entry.sourceId)}" is not a verified reusable session IR order; compile a fresh order in "orders" instead`,
      );
    }
    if (seenReusedIds.has(sourceId)) {
      throw new Error(`${p}.sourceId "${sourceId}" is duplicated`);
    }
    seenReusedIds.add(sourceId);

    const eventDecl = eventsByType.get(sourceOrder.eventType);
    if (eventDecl === undefined) {
      throw new Error(
        `${p}: reused order "${sourceId}" references undeclared eventType "${sourceOrder.eventType}"`,
      );
    }
    if (seenEventTypes.has(sourceOrder.eventType)) {
      throw new Error(
        `${p}: eventType "${sourceOrder.eventType}" is duplicated across reuse/orders; emit at most one order per eventType`,
      );
    }
    seenEventTypes.add(sourceOrder.eventType);

    const usedSkills = new Set<string>();
    const reboundRoot = rebindIrProgramSkillTargets(
      sourceOrder.program.root,
      skillsById,
      usedSkills,
      `${p}.program`,
    );
    const validated = validateAndPackageOrderProgram({
      path: p,
      eventType: sourceOrder.eventType,
      eventDecl,
      rawConditions: sourceOrder.conditions,
      rootNode: reboundRoot,
      usedSkills,
      skillsById,
    });

    const priorDurationSeconds = Math.round(
      (sourceOrder.expiresAt - sourceOrder.createdAt) / 1_000,
    );
    const defaultDurationSeconds =
      Number.isSafeInteger(priorDurationSeconds) &&
      priorDurationSeconds >= 1 &&
      priorDurationSeconds <= 86_400
        ? priorDurationSeconds
        : 3_600;

    const expiresCheck = validateTimingInteger(
      overrides.expiresInSeconds ??
        (typeof entry.expiresInSeconds === "number"
          ? entry.expiresInSeconds
          : defaultDurationSeconds),
      `${p}.expiresInSeconds`,
      1,
      86_400,
    );
    if (typeof expiresCheck === "string") throw new Error(expiresCheck);
    const expiresInSeconds = expiresCheck;

    const maxTriggersCheck = validateTimingInteger(
      overrides.maxTriggers ??
        (typeof entry.maxTriggers === "number"
          ? entry.maxTriggers
          : sourceOrder.maxTriggers),
      `${p}.maxTriggers`,
      1,
      100,
    );
    if (typeof maxTriggersCheck === "string") throw new Error(maxTriggersCheck);
    const maxTriggers = maxTriggersCheck;

    const cooldownCheck = validateTimingInteger(
      overrides.cooldownSeconds ??
        (typeof entry.cooldownSeconds === "number"
          ? entry.cooldownSeconds
          : sourceOrder.cooldownSeconds),
      `${p}.cooldownSeconds`,
      0,
      3_600,
    );
    if (typeof cooldownCheck === "string") throw new Error(cooldownCheck);
    const cooldownSeconds = cooldownCheck;

    const interruptActive =
      typeof entry.interruptActive === "boolean"
        ? entry.interruptActive
        : sourceOrder.interruptActive === true;
    const rawNote =
      typeof entry.note === "string" && entry.note.trim().length > 0
        ? entry.note.trim()
        : sourceOrder.note;
    const note =
      rawNote !== undefined && rawNote.length > 0 ? boundedText(rawNote, 200) : undefined;

    if (!replacesOrderIds.includes(sourceId)) {
      replacesOrderIds.push(sourceId);
    }
    reusedOrderIds.push(sourceId);
    compiledOrders.push({
      id: input.generateOrderId(),
      eventType: sourceOrder.eventType,
      conditions: validated.conditions,
      program: validated.document,
      eventInputSchema: validated.signalSchema,
      summarySkills: [...usedSkills],
      ...(interruptActive ? { interruptActive: true } : {}),
      ...(note === undefined ? {} : { note }),
      createdAt: now,
      expiresAt: now + expiresInSeconds * 1_000,
      maxTriggers,
      cooldownSeconds,
      triggerCount: 0,
    });
  }

  for (let i = 0; i < rawOrders.length; i += 1) {
    const entry = rawOrders[i];
    const p = `orders[${i}]`;
    if (!isRecord(entry)) {
      throw new Error(`${p} must be an object`);
    }
    if (typeof entry.eventType !== "string" || !eventsByType.has(entry.eventType)) {
      throw new Error(
        `${p}.eventType "${String(entry.eventType)}" is not a declared eventType (${[...eventsByType.keys()].join(", ")})`,
      );
    }
    if (seenEventTypes.has(entry.eventType)) {
      throw new Error(
        `${p}.eventType "${entry.eventType}" is duplicated; combine all steps and branches for the same eventType into ONE order using sequence/if nodes`,
      );
    }
    seenEventTypes.add(entry.eventType);

    const eventDecl = eventsByType.get(entry.eventType)!;

    const interruptActive = entry.interruptActive === true;
    const expiresCheck = validateTimingInteger(
      overrides.expiresInSeconds ??
        (typeof entry.expiresInSeconds === "number" ? entry.expiresInSeconds : 3_600),
      `${p}.expiresInSeconds`,
      1,
      86_400,
    );
    if (typeof expiresCheck === "string") throw new Error(expiresCheck);
    const expiresInSeconds = expiresCheck;

    const maxTriggersCheck = validateTimingInteger(
      overrides.maxTriggers ??
        (typeof entry.maxTriggers === "number" ? entry.maxTriggers : 25),
      `${p}.maxTriggers`,
      1,
      100,
    );
    if (typeof maxTriggersCheck === "string") throw new Error(maxTriggersCheck);
    const maxTriggers = maxTriggersCheck;

    const cooldownCheck = validateTimingInteger(
      overrides.cooldownSeconds ??
        (typeof entry.cooldownSeconds === "number"
          ? entry.cooldownSeconds
          : input.defaultCooldownSeconds),
      `${p}.cooldownSeconds`,
      0,
      3_600,
    );
    if (typeof cooldownCheck === "string") throw new Error(cooldownCheck);
    const cooldownSeconds = cooldownCheck;
    const rawNote = typeof entry.note === "string" ? entry.note.trim() : "";
    const note = rawNote.length > 0 ? boundedText(rawNote, 200) : undefined;

    const usedSkills = new Set<string>();
    const rootNode = desugarNode(entry.program, `${p}.program`, skillsById, usedSkills);
    const validated = validateAndPackageOrderProgram({
      path: p,
      eventType: entry.eventType,
      eventDecl,
      rawConditions: entry.conditions ?? [],
      rootNode,
      usedSkills,
      skillsById,
    });

    compiledOrders.push({
      id: input.generateOrderId(),
      eventType: entry.eventType,
      conditions: validated.conditions,
      program: validated.document,
      eventInputSchema: validated.signalSchema,
      summarySkills: [...usedSkills],
      ...(interruptActive ? { interruptActive: true } : {}),
      ...(note === undefined ? {} : { note }),
      createdAt: now,
      expiresAt: now + expiresInSeconds * 1_000,
      maxTriggers,
      cooldownSeconds,
      triggerCount: 0,
    });
  }

  return {
    status: "ok",
    summary,
    replacesOrderIds,
    reusedOrderIds,
    orders: compiledOrders,
  };
}

function buildStaticSystemPrompt(
  domain: ReflexDesignDomainSpec,
  baseSkillContracts: readonly ReflexDesignSkillContract[],
): string {
  const eventLines = domain.eventSchemas.map(
    (entry) =>
      `- ${entry.eventType}: ${entry.description}\n  payloadSchema: ${JSON.stringify(entry.payloadSchema)}`,
  );
  const skillLines = [...baseSkillContracts]
    .sort((a, b) => a.ref.skillId.localeCompare(b.ref.skillId))
    .map((skill) => {
      const lines = [
        `- ${skill.ref.skillId} (readOnly: ${skill.readOnly}): ${boundedText(skill.description.replace(/\s+/g, " ").trim(), MAX_SKILL_DESCRIPTION_CHARS)}`,
        `  inputSchema: ${JSON.stringify(skill.inputContract.input)}`,
      ];
      if (skill.readOnly && skill.outputContract.output.type === "object") {
        lines.push(`  outputSchema: ${JSON.stringify(skill.outputContract.output)}`);
      }
      return lines.join("\n");
    });

  return [
    "You are an isolated Reflex IR Compiler Subagent for Ludens.",
    "The Main Agent sends a natural-language tactical reaction intent. You compile it into 1..4 static, bounded, type-checked Event + L6.3 IR Standing Orders (or return status:\"cannot_fulfill\" when prerequisites or events are genuinely absent).",
    "Return ONLY one valid JSON object (prefer 2-space multi-line indentation for nested programs so braces stay balanced). No prose before or after. No markdown fences.",
    "",
    "Allowed JSON shapes:",
    '1. Success: {"status":"ok","summary":"concise summary","replacesOrderIds":["..."],"reuse":[{"sourceId":"ord_...","expiresInSeconds":3600,"maxTriggers":25,"cooldownSeconds":3,"note":"optional label"}],"orders":[{"eventType":"...","conditions":[{"field":"payload.xxx","op":"eq|ne|lt|gt|in|exists","value":...}],"interruptActive":true,"expiresInSeconds":3600,"maxTriggers":25,"cooldownSeconds":3,"note":"concise intent label","program":<Node>}]} (omit empty `reuse` or `orders`; total across both must be 1..4)',
    '2. Fail-honest refusal: {"status":"cannot_fulfill","reason":"...","missingFacts":["..."]}',
    "",
    "Program <Node> syntax (deterministically compiled to L6.3 SkillIrDocument):",
    '- Call: {"type":"call","id":"unique_step_id","skill":"<skillId>","inputs":{...}}',
    '- Sequence: {"type":"sequence","steps":[<Node>, ...]}',
    '- Branch: {"type":"if","condition":<Cond>,"then":<Node>,"else"?:<Node>,"onFalse"?:"continue"|"stop"}',
    "",
    "Dynamic references inside inputs or <Cond>:",
    '- Event field: {"$event":"payload.<field>"} (or top-level signal field). Guard optional event fields with an `if` (`exists`) or top-level `conditions` check.',
    '- Prior step output: {"$from":{"step":"<priorCallId>","path":"<field>"}} (only fields declared in that Skill outputSchema).',
    "",
    "Condition <Cond> syntax inside `if`:",
    '- {"op":"compare","cmp":"eq|neq|lt|lte|gt|gte","left":<Val>,"right":<Val>}',
    '- {"op":"exists","value":<Val>}',
    '- {"op":"not","value":<Cond>} | {"op":"and"|"or","values":[<Cond>,<Cond>,...]}',
    "",
    "Strict Compiler & Autonomy Rules:",
    "1. NEVER fabricate a different strategy when prerequisites are missing. If the intent requires equipment/items absent from the read-only equipment snapshot, or relies on an event/capability not listed below, return status:\"cannot_fulfill\" with factual missingFacts.",
    "2. Emit AT MOST ONE order per `eventType`: combine multi-step actions with `sequence`, and combine per-target/per-condition logic on the same eventType with `if`/`else` inside ONE order's `program`. When the intent covers distinct phases or trigger classes and the Event Schemas declare separate eventTypes for them, emit complementary orders (up to 4 total, 1 per eventType) so each requested phase is covered.",
    "3. Match EVERY Skill `inputs` strictly to its authoritative inputSchema (no extra undeclared fields). Top-level `conditions` only accepts ops `eq|ne|lt|gt|in|exists` (use `ne` in `conditions`, `neq` in IR `compare`).",
    "4. If any call specifies a literal `expectedName`, constrain `payload.entityName` in top-level `conditions` or an enclosing `if` so unrelated entities do not trigger a mismatched call.",
    "5. If currently active orders overlap or conflict with the new intent, list their IDs in `replacesOrderIds`.",
    "6. When a Previously Verified Session Reflex (or active IR order) already matches the intent AND its literal gear/item inputs still match the current equipment snapshot, prefer fast-path reuse via `reuse: [{\"sourceId\":\"...\"}]` (optionally updating timing/budget or note) instead of rewriting the IR. If equipment or requirements changed (e.g., new shield/weapon/food or different threshold), emit a freshly compiled order in `orders` instead.",
    "7. Omit optional volatile slot/index parameters when an item/resource identifier alone satisfies the Skill inputSchema, unless the intent explicitly pins a slot/index or disambiguation is required. However, when a Skill inputSchema accepts BOTH an entity/target identifier AND a fallback position/origin coordinate AND the trigger Event Schema provides both, bind BOTH from the event payload so the reaction still executes if the target despawns or leaves line of sight before dispatch. Respect declared optional obstacle/barrier/status fields on Event Schemas when the intent scopes to unobstructed or active targets.",
    "8. Keep internal thinking concise (<=120 words): check prerequisites, check reusable session reflexes first, pick exact event(s) and discriminating filters, verify exact Skill input fields, emit JSON immediately.",
    ...(domain.domainNotes ? ["", "Domain Factual Notes:", domain.domainNotes.trim()] : []),
    "",
    "Authoritative Event Schemas:",
    ...eventLines,
    "",
    "Authoritative Base Skill Contracts:",
    ...skillLines,
  ].join("\n");
}

const DEFAULT_REFLEX_THINKING_PROTOCOL = [
  "Thinking protocol (<=90 words, single pass, fill 3 lines then emit JSON):",
  "- Prereqs & Reuse: <missing prerequisites/capability? any reusable order matches?>",
  "- Plan: <eventType(s) + key filters + exact Skill input fields (skip redundant schema recap)>",
  "- Emit: <output the single valid JSON immediately without pre-drafting JSON inside thinking>",
].join("\n");

function buildDynamicUserBrief(input: {
  readonly intent: string;
  readonly overrides: ReflexDesignOverrides;
  readonly activeOrders: readonly StandingOrder[];
  readonly reusableOrders: readonly StandingOrder[];
  readonly derivedSkills: readonly ReflexDesignSkillContract[];
  readonly equipmentSummary?: string;
  readonly includeThinkingProtocol: boolean;
}): string {
  const overrideParts = [
    input.overrides.expiresInSeconds === undefined
      ? undefined
      : `expiresInSeconds=${input.overrides.expiresInSeconds}`,
    input.overrides.maxTriggers === undefined
      ? undefined
      : `maxTriggers=${input.overrides.maxTriggers}`,
    input.overrides.cooldownSeconds === undefined
      ? undefined
      : `cooldownSeconds=${input.overrides.cooldownSeconds}`,
  ].filter((part): part is string => part !== undefined);

  const formatOrderLine = (order: StandingOrder, includeHistory: boolean): string => {
    const literalSummary = summarizeIrLiteralInputs(order.program?.root);
    return (
      `- ${order.id} [${order.eventType}] skills=${standingOrderSkillLabel(order)} interrupt=${order.interruptActive === true}` +
      (includeHistory
        ? ` triggers=${order.triggerCount}/${order.maxTriggers} rejected=${order.rejectedCount ?? 0}`
        : "") +
      (order.note ? ` note="${order.note}"` : "") +
      ` conditions=${JSON.stringify(order.conditions)}` +
      (literalSummary === undefined ? "" : ` literals=${literalSummary}`)
    );
  };

  const existingLines =
    input.activeOrders.length === 0
      ? ["(none)"]
      : input.activeOrders.map((order) => formatOrderLine(order, false));

  const reusableLines =
    input.reusableOrders.length === 0
      ? []
      : [
          "",
          "Previously Verified Session Reflexes (eligible for `reuse` if intent and literal gear/items still match current equipment):",
          ...input.reusableOrders.map((order) => formatOrderLine(order, true)),
        ];

  const derivedLines =
    input.derivedSkills.length === 0
      ? []
      : [
          "",
          "Active Derived Skills (also callable by skillId):",
          ...input.derivedSkills.map(
            (skill) =>
              `- ${skill.ref.skillId}: ${boundedText(skill.description.replace(/\s+/g, " ").trim(), 140)} | inputSchema=${JSON.stringify(skill.inputContract.input)}`,
          ),
        ];

  return [
    `Main Agent Reflex Intent:\n${input.intent}`,
    ...(overrideParts.length > 0
      ? [`Requested Timing/Budget Overrides: ${overrideParts.join(", ")}`]
      : []),
    ...(input.equipmentSummary !== undefined && input.equipmentSummary.trim().length > 0
      ? ["", `Read-only Equipment & Inventory Snapshot:\n${input.equipmentSummary.trim()}`]
      : []),
    "",
    `Currently Active Standing Orders:\n${existingLines.join("\n")}`,
    ...reusableLines,
    ...derivedLines,
    ...(input.includeThinkingProtocol ? ["", DEFAULT_REFLEX_THINKING_PROTOCOL] : []),
  ].join("\n");
}

/**
 * Compact ephemeral tail projection for `<runtime_context>` reporting active or
 * recently completed `reflex__design` jobs. Returns `undefined` when idle.
 */
export function formatReflexDesignJobsTail(
  jobs: readonly ReflexDesignJobRecord[],
  now: number,
): string | undefined {
  const relevant = jobs.filter(
    (job) =>
      job.status === "running" ||
      now - (job.completedAt ?? job.updatedAt) <= RECENT_TAIL_WINDOW_MS,
  );
  if (relevant.length === 0) {
    return undefined;
  }
  const lines = relevant.slice(-3).map((job) => {
    const mounted =
      job.mountedOrderIds !== undefined && job.mountedOrderIds.length > 0
        ? ` mounted=[${job.mountedOrderIds.join(",")}]`
        : "";
    const reused =
      job.reusedOrderIds !== undefined && job.reusedOrderIds.length > 0
        ? ` reused=[${job.reusedOrderIds.join(",")}]`
        : "";
    const replaced =
      job.replacedOrderIds !== undefined && job.replacedOrderIds.length > 0
        ? ` replaced=[${job.replacedOrderIds.join(",")}]`
        : "";
    const detail =
      job.summary !== undefined
        ? ` — ${boundedText(job.summary, 140)}`
        : job.errorMessage !== undefined
          ? ` — ${boundedText(job.errorMessage, 140)}`
          : "";
    const missing =
      job.missingFacts !== undefined && job.missingFacts.length > 0
        ? ` (missing: ${boundedText(job.missingFacts.join("; "), 120)})`
        : "";
    return `- [${job.status}] ${job.jobId}${mounted}${reused}${replaced}${detail}${missing}`;
  });
  return [
    "Background Reflex IR compiler status (auto-notifies on completion; do not poll status):",
    ...lines,
  ].join("\n");
}

function failedTool(content: string, errorCode = "invalid_arguments"): ToolHandlerResult {
  return {
    status: "failed",
    content,
    metadata: { errorCode },
  };
}

export function createReflexDesignSubagent(
  options: ReflexDesignSubagentOptions,
): ReflexDesignSubagentHandle {
  const clock = options.clock ?? Date.now;
  const generateId =
    options.generateId ?? (() => `rflxdes_${randomUUID().slice(0, 12)}`);
  const maxAttempts = Math.max(
    1,
    Math.min(6, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
  );
  const maxDurationMs = Math.max(
    1_000,
    Math.floor(options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS),
  );
  const maxOutputTokens = Math.max(
    256,
    Math.floor(options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
  );
  const defaultCooldownSeconds = options.defaultCooldownSeconds ?? 5;
  const reasoning: ReasoningRequest | undefined =
    options.reasoning?.enabled && options.reasoning.effort === undefined
      ? { enabled: true, effort: "low" }
      : options.reasoning;

  const jobsBySession = new Map<string, ReflexDesignJobRecord[]>();
  const runningStatusPolledBySession = new Map<
    string,
    { readonly turnId: string; readonly jobIds: Set<string> }
  >();
  let activeWorker: {
    readonly jobId: string;
    readonly sessionId: string;
    readonly controller: AbortController;
    readonly promise: Promise<void>;
  } | null = null;
  let disposed = false;

  const listJobs = (sessionId: string): ReflexDesignJobRecord[] => {
    let entries = jobsBySession.get(sessionId);
    if (entries === undefined) {
      entries = [];
      jobsBySession.set(sessionId, entries);
    }
    return entries;
  };

  const persistJobs = (): void => {
    if (options.jobStore === undefined) return;
    const allJobs = [...jobsBySession.values()].flat().sort(
      (a, b) => a.createdAt - b.createdAt || a.jobId.localeCompare(b.jobId),
    );
    void options.jobStore
      .save(options.sessionKey, allJobs.slice(-MAX_STORED_JOBS))
      .catch(() => undefined);
  };

  const upsertJob = (record: ReflexDesignJobRecord): void => {
    const entries = listJobs(record.sessionId);
    const index = entries.findIndex((item) => item.jobId === record.jobId);
    if (index >= 0) {
      entries[index] = record;
    } else {
      entries.push(record);
      if (entries.length > MAX_STORED_JOBS) {
        entries.splice(0, entries.length - MAX_STORED_JOBS);
      }
    }
    persistJobs();
  };

  const runWorker = async (
    initial: ReflexDesignJobRecord,
    overrides: ReflexDesignOverrides,
    controller: AbortController,
  ): Promise<void> => {
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, maxDurationMs);
    deadline.unref();
    let current = initial;
    try {
      const domain = options.domain;
      if (domain === undefined || domain.eventSchemas.length === 0) {
        current = {
          ...current,
          status: "cannot_fulfill",
          summary:
            "This game adapter does not declare structured event schemas for reflex__design.",
          missingFacts: ["adapter reflexDomain.eventSchemas is unavailable"],
          updatedAt: clock(),
          completedAt: clock(),
        };
        upsertJob(current);
        options.onJobCompleted?.(current);
        return;
      }

      const allContracts = await options.listSkillContracts();
      controller.signal.throwIfAborted();
      const baseContracts: ReflexDesignSkillContract[] = [];
      const derivedContracts: ReflexDesignSkillContract[] = [];
      const skillsById = new Map<string, ReflexDesignSkillContract>();
      for (const contract of allContracts) {
        skillsById.set(contract.ref.skillId, contract);
        if (contract.ref.contentHash.length > 0 && contract.inputContract.ref.id === "ludens.core/derived") {
          derivedContracts.push(contract);
        } else {
          baseContracts.push(contract);
        }
      }

      const eventsByType = new Map(
        domain.eventSchemas.map((entry) => [entry.eventType, entry]),
      );
      const now0 = clock();
      const unobserved0 = options.readUnobservedIntervals?.();
      const allStoredOrders = await options.store.list(options.sessionKey);
      const existingOrders = allStoredOrders.filter((order) =>
        isStandingOrderActive(order, now0, unobserved0),
      );
      const activeOrderIds = new Set(existingOrders.map((order) => order.id));
      const reusableOrders = selectReusableOrders(allStoredOrders, activeOrderIds);
      const reusableById = new Map<string, StandingOrder>(
        allStoredOrders
          .filter(
            (order) =>
              order.program !== undefined && (order.rejectedCount ?? 0) === 0,
          )
          .map((order) => [order.id, order]),
      );
      const equipmentSummary = await options.readEquipmentSummary?.();
      controller.signal.throwIfAborted();

      const systemPrompt = buildStaticSystemPrompt(domain, baseContracts);
      const userBrief = buildDynamicUserBrief({
        intent: initial.intent,
        overrides,
        activeOrders: existingOrders,
        reusableOrders,
        derivedSkills: derivedContracts,
        equipmentSummary,
        includeThinkingProtocol: reasoning?.enabled !== false,
      });

      const messages: MindMessage[] = [
        { id: "sys", role: "system", content: systemPrompt, createdAt: clock() },
        { id: "u0", role: "user", content: userBrief, createdAt: clock() },
      ];

      let compiled: CompiledReflexDesignResult | null = null;
      let lastError = "reflex design failed";
      let attemptMaxOutputTokens = maxOutputTokens;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        controller.signal.throwIfAborted();
        current = { ...current, attempts: attempt, updatedAt: clock() };
        upsertJob(current);

        const response = await options.model.generate(
          {
            requestId: `${initial.jobId}_a${attempt}`,
            model: options.modelName,
            messages: [...messages],
            tools: [],
            maxOutputTokens: attemptMaxOutputTokens,
            ...(reasoning === undefined ? {} : { reasoning }),
            metadata: { purpose: "reflex_design" },
          },
          controller.signal,
        );
        controller.signal.throwIfAborted();

        const rawContent = response.content ?? "";
        messages.push({
          id: `a${attempt}`,
          role: "assistant",
          content: rawContent.length > 0 ? rawContent : "(empty response)",
          createdAt: clock(),
        });

        if (response.finishReason === "length") {
          lastError = `model output was truncated at maxOutputTokens=${attemptMaxOutputTokens} (finishReason=length)`;
          if (attempt < maxAttempts) {
            if (attemptMaxOutputTokens < MAX_LENGTH_RETRY_OUTPUT_TOKENS) {
              attemptMaxOutputTokens = Math.min(
                MAX_LENGTH_RETRY_OUTPUT_TOKENS,
                Math.max(attemptMaxOutputTokens * 2, attemptMaxOutputTokens + 2_000),
              );
            }
            messages.push({
              id: `u${attempt}`,
              role: "user",
              content:
                "Your previous response was truncated by the output token limit (finishReason=length). Keep internal reasoning minimal and return ONLY one complete compact JSON object with no extra whitespace or prose.",
              createdAt: clock(),
            });
          }
          continue;
        }

        try {
          const parsedJson = extractSingleJsonObject(rawContent);
          compiled = compileDesignResponse({
            raw: parsedJson,
            eventsByType,
            skillsById,
            existingOrderIds: new Set(allStoredOrders.map((o) => o.id)),
            reusableById,
            overrides,
            defaultCooldownSeconds,
            now: clock(),
            generateOrderId: () => `ord_${randomUUID().slice(0, 8)}`,
          });
          break;
        } catch (error) {
          lastError = errorMessage(error);
          if (attempt < maxAttempts) {
            const retryContent =
              error instanceof JsonSyntaxDiagnosticError
                ? `JSON syntax error (your output could not be parsed as valid JSON; fix the JSON punctuation/bracing error, not schema fields):\n${lastError}\nReturn the complete repaired JSON object formatted with 2-space multi-line indentation so every opening and closing brace aligns clearly.`
                : `Static validation failed:\n${lastError}\nFix ONLY the exact invalid field or type and return the complete repaired JSON object.`;
            messages.push({
              id: `u${attempt}`,
              role: "user",
              content: retryContent,
              createdAt: clock(),
            });
          }
        }
      }

      if (compiled === null) {
        current = {
          ...current,
          status: "failed",
          errorMessage: lastError,
          updatedAt: clock(),
          completedAt: clock(),
        };
        upsertJob(current);
        options.onJobCompleted?.(current);
        return;
      }

      if (compiled.status === "cannot_fulfill") {
        current = {
          ...current,
          status: "cannot_fulfill",
          summary: compiled.reason,
          missingFacts: compiled.missingFacts,
          updatedAt: clock(),
          completedAt: clock(),
        };
        upsertJob(current);
        options.onJobCompleted?.(current);
        return;
      }

      const persisted = await options.store.replaceOrders(
        options.sessionKey,
        {
          removeIds: compiled.replacesOrderIds,
          createOrders: compiled.orders,
        },
        "agent_tool",
        options.readUnobservedIntervals?.(),
      );
      await options.onOrdersMounted?.();
      const finishedAt = clock();
      current = {
        ...current,
        status: "completed",
        summary: compiled.summary,
        mountedOrderIds: persisted.createdOrders.map((order) => order.id),
        ...(compiled.reusedOrderIds.length > 0
          ? { reusedOrderIds: compiled.reusedOrderIds }
          : {}),
        ...(persisted.removedIds.length > 0
          ? { replacedOrderIds: persisted.removedIds }
          : {}),
        updatedAt: finishedAt,
        completedAt: finishedAt,
      };
      upsertJob(current);
      options.onJobCompleted?.(current);
    } catch (error) {
      const finishedAt = clock();
      const cancelled = controller.signal.aborted && !timedOut;
      current = {
        ...current,
        status: cancelled ? "cancelled" : "failed",
        errorMessage: timedOut
          ? "Reflex design job timed out."
          : cancelled
            ? "Reflex design job was cancelled."
            : errorMessage(error),
        updatedAt: finishedAt,
        completedAt: finishedAt,
      };
      upsertJob(current);
      if (!disposed) {
        options.onJobCompleted?.(current);
      }
    } finally {
      clearTimeout(deadline);
      if (activeWorker?.jobId === initial.jobId) {
        activeWorker = null;
      }
    }
  };

  const declaredEventTypes =
    options.domain?.eventSchemas
      .map((event) => event.eventType.trim())
      .filter((eventType) => eventType.length > 0) ?? [];
  const supportedEventsClause =
    declaredEventTypes.length > 0
      ? ` Supported trigger events for this game: ${declaredEventTypes.join(", ")}.`
      : "";

  const tool: RegisteredTool = {
    name: REFLEX_DESIGN_TOOL_NAME,
    description:
      "Delegate a natural-language tactical reaction requirement to an isolated background Reflex IR Compiler Subagent. It checks prerequisites against your current equipment and event schemas, compiles static type-checked L6.3 IR standing order(s), and mounts them immediately upon validation (or reports cannot_fulfill if prerequisites/events are missing). Runs asynchronously without blocking gameplay." +
      supportedEventsClause,
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: [...REFLEX_DESIGN_OPERATIONS],
          description:
            'Defaults to "start". Use "status", "list", or "cancel" to inspect or cancel background reflex design jobs.',
        },
        intent: {
          type: "string",
          minLength: 1,
          maxLength: MAX_INTENT_CHARS,
          description:
            "Natural-language description of when and how to react (e.g., guard and counter-attack approaching hostiles, seal newly exposed hazards, retreat on low vitals, or replace an existing reflex). Required for operation:'start'.",
        },
        expiresInSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 86_400,
          description: "Optional wall-clock validity override in seconds (1..86400).",
        },
        maxTriggers: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Optional trigger budget override (1..100).",
        },
        cooldownSeconds: {
          type: "integer",
          minimum: 0,
          maximum: 3_600,
          description: "Optional minimum cooldown override in seconds (0..3600).",
        },
        jobId: {
          type: "string",
          description: "Job identifier for operation:'status' or operation:'cancel'.",
        },
      },
      additionalProperties: false,
    },
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 5_000,
    async handler(args, context) {
      const sessionId = String(context.sessionId as SessionId);
      const op = (args.operation ?? "start") as string;
      if (!REFLEX_DESIGN_OPERATIONS.includes(op as ReflexDesignOperation)) {
        return failedTool(
          `operation must be one of: ${REFLEX_DESIGN_OPERATIONS.join(", ")}`,
        );
      }

      if (op === "list") {
        const jobs = listJobs(sessionId);
        return {
          status: "completed",
          content: JSON.stringify({ jobs }),
        };
      }

      if (op === "status") {
        const jobs = listJobs(sessionId);
        const targetId = typeof args.jobId === "string" ? args.jobId : undefined;
        const job =
          targetId !== undefined
            ? jobs.find((entry) => entry.jobId === targetId)
            : jobs.at(-1);
        if (job === undefined) {
          return failedTool("reflex design job was not found", "not_found");
        }
        const turnId =
          typeof context.turnId === "string" && context.turnId.length > 0
            ? context.turnId
            : null;
        if (turnId !== null) {
          let turnState = runningStatusPolledBySession.get(sessionId);
          if (turnState === undefined || turnState.turnId !== turnId) {
            turnState = { turnId, jobIds: new Set<string>() };
            runningStatusPolledBySession.set(sessionId, turnState);
          }
          if (job.status === "running") {
            if (turnState.jobIds.has(job.jobId)) {
              return failedTool(
                `reflex design job "${job.jobId}" was already checked as running in this turn; wait for automatic completion notification instead of polling status.`,
                "redundant_status_poll",
              );
            }
            turnState.jobIds.add(job.jobId);
          } else {
            turnState.jobIds.delete(job.jobId);
          }
        }
        return {
          status: "completed",
          content: JSON.stringify({ job }),
        };
      }

      if (op === "cancel") {
        if (
          activeWorker === null ||
          activeWorker.sessionId !== sessionId ||
          (typeof args.jobId === "string" &&
            args.jobId.length > 0 &&
            activeWorker.jobId !== args.jobId)
        ) {
          return failedTool("no matching active reflex design job to cancel", "not_found");
        }
        const cancelledId = activeWorker.jobId;
        activeWorker.controller.abort();
        return {
          status: "completed",
          content: JSON.stringify({ cancelled: true, jobId: cancelledId }),
        };
      }

      // operation === "start"
      if (disposed) {
        return failedTool("reflex design subagent has been disposed", "unavailable");
      }
      if (activeWorker !== null) {
        return failedTool(
          `a reflex design job (${activeWorker.jobId}) is already running; wait for completion notification or cancel it first`,
          "busy",
        );
      }
      const rawIntent = args.intent;
      if (
        typeof rawIntent !== "string" ||
        rawIntent.trim().length === 0 ||
        rawIntent.length > MAX_INTENT_CHARS
      ) {
        return failedTool(
          `intent must be a non-empty string of at most ${MAX_INTENT_CHARS} characters`,
        );
      }
      const overrides: ReflexDesignOverrides = {};
      if (args.expiresInSeconds !== undefined) {
        const checked = validateTimingInteger(
          args.expiresInSeconds,
          "expiresInSeconds",
          1,
          86_400,
        );
        if (typeof checked === "string") return failedTool(checked);
        (overrides as { expiresInSeconds: number }).expiresInSeconds = checked;
      }
      if (args.maxTriggers !== undefined) {
        const checked = validateTimingInteger(
          args.maxTriggers,
          "maxTriggers",
          1,
          100,
        );
        if (typeof checked === "string") return failedTool(checked);
        (overrides as { maxTriggers: number }).maxTriggers = checked;
      }
      if (args.cooldownSeconds !== undefined) {
        const checked = validateTimingInteger(
          args.cooldownSeconds,
          "cooldownSeconds",
          0,
          3_600,
        );
        if (typeof checked === "string") return failedTool(checked);
        (overrides as { cooldownSeconds: number }).cooldownSeconds = checked;
      }

      const now = clock();
      const jobId = generateId();
      const record: ReflexDesignJobRecord = {
        jobId,
        sessionId,
        intent: rawIntent.trim(),
        status: "running",
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      };
      upsertJob(record);

      const controller = new AbortController();
      const promise = runWorker(record, overrides, controller);
      activeWorker = { jobId, sessionId, controller, promise };

      return {
        status: "completed",
        content: JSON.stringify({
          status: "running",
          jobId,
          note: "Reflex IR compilation started in background. You will be notified automatically once validated and mounted; do not poll status.",
        }),
        metadata: { jobId },
      };
    },
  };

  return {
    tool,
    readJobs(sessionId) {
      return [...listJobs(sessionId)];
    },
    async reconcileDisconnected() {
      if (options.jobStore === undefined) return;
      const loaded = await options.jobStore.list(options.sessionKey).catch(() => []);
      if (loaded.length === 0) return;
      const now = clock();
      let changed = false;
      for (const job of loaded) {
        const reconciled: ReflexDesignJobRecord =
          job.status === "running"
            ? (() => {
                changed = true;
                return {
                  ...job,
                  status: "failed",
                  errorMessage: "Reflex design job was interrupted by session restart.",
                  updatedAt: now,
                  completedAt: now,
                };
              })()
            : job;
        const entries = listJobs(reconciled.sessionId);
        const existingIdx = entries.findIndex((item) => item.jobId === reconciled.jobId);
        if (existingIdx >= 0) {
          entries[existingIdx] = reconciled;
        } else {
          entries.push(reconciled);
        }
      }
      if (changed) {
        persistJobs();
      }
    },
    async dispose() {
      disposed = true;
      runningStatusPolledBySession.clear();
      if (activeWorker !== null) {
        const pending = activeWorker.promise;
        activeWorker.controller.abort();
        await pending.catch(() => undefined);
      }
    },
  };
}

export interface ReflexDesignEventSourceOptions {
  readonly gameId: string;
  readonly clock?: () => number;
}

export interface ReflexDesignEventSource {
  readonly source: GameEventSource;
  normalizerFor(sessionId: SessionId): GameEventNormalizer;
  /** Emits one terminal `reflex__design` job result to subscribed P5 ingress. */
  emitResult(record: ReflexDesignJobRecord): boolean;
}

/**
 * Composition-owned P5 event source for terminal asynchronous `reflex__design`
 * subagent outcomes (`completed`, `cannot_fulfill`, `failed`). Delivering them
 * through P5 ensures durable `[Event observation]` persistence in the session
 * transcript and clean deferral while another game execution is in flight.
 */
export function createReflexDesignEventSource(
  options: ReflexDesignEventSourceOptions,
): ReflexDesignEventSource {
  const clock = options.clock ?? Date.now;
  const listeners = new Set<(raw: unknown) => void>();
  let sequence = 0;

  const source: GameEventSource = {
    id: REFLEX_DESIGN_EVENT_SOURCE_ID,
    capabilities: {
      sourceEpoch: REFLEX_DESIGN_EVENT_SOURCE_EPOCH,
      supportsReplay: false,
    },
    async subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  const buildSignal = (
    sessionId: SessionId,
    raw: unknown,
  ): GameSignal | null => {
    if (!isRecord(raw) || !isRecord(raw.reflexDesignResult)) {
      return null;
    }
    const job = raw.reflexDesignResult as unknown as ReflexDesignJobRecord;
    if (
      typeof job.jobId !== "string" ||
      (job.status !== "completed" &&
        job.status !== "cannot_fulfill" &&
        job.status !== "failed")
    ) {
      return null;
    }
    const sequenceValue =
      typeof raw.sequence === "number" ? raw.sequence : 0;
    const eventType = `ludens.reflex_design.${job.status}`;
    const jobId = boundedText(job.jobId, 60);

    let summary: string;
    if (job.status === "completed") {
      const mounted =
        job.mountedOrderIds !== undefined && job.mountedOrderIds.length > 0
          ? ` mounted=[${job.mountedOrderIds.join(",")}]`
          : "";
      const reused =
        job.reusedOrderIds !== undefined && job.reusedOrderIds.length > 0
          ? ` reused=[${job.reusedOrderIds.join(",")}]`
          : "";
      const replaced =
        job.replacedOrderIds !== undefined && job.replacedOrderIds.length > 0
          ? ` replaced=[${job.replacedOrderIds.join(",")}]`
          : "";
      const detail =
        job.summary !== undefined && job.summary.length > 0
          ? ` — ${boundedText(job.summary, 240)}`
          : "";
      summary = `reflex__design ${jobId} completed:${mounted}${reused}${replaced}${detail}.`;
    } else if (job.status === "cannot_fulfill") {
      const reason = boundedText(
        job.summary ?? "prerequisites or event schemas unavailable",
        220,
      );
      const missing =
        job.missingFacts !== undefined && job.missingFacts.length > 0
          ? ` (missing: ${boundedText(job.missingFacts.join("; "), 180)})`
          : "";
      summary = `reflex__design ${jobId} cannot_fulfill: ${reason}${missing}. No standing orders were mounted.`;
    } else {
      const err = boundedText(job.errorMessage ?? "compilation failed", 240);
      summary = `reflex__design ${jobId} failed (attempts=${job.attempts}): ${err}. No standing orders were mounted; inspect via reflex__design({ operation: "status", jobId: "${jobId}" }) or retry with reflex__design if needed.`;
    }

    const payload: Record<string, unknown> = {
      jobId: job.jobId,
      status: job.status,
      attempts: job.attempts,
      ...(job.mountedOrderIds === undefined
        ? {}
        : { mountedOrderIds: job.mountedOrderIds }),
      ...(job.reusedOrderIds === undefined
        ? {}
        : { reusedOrderIds: job.reusedOrderIds }),
      ...(job.replacedOrderIds === undefined
        ? {}
        : { replacedOrderIds: job.replacedOrderIds }),
      ...(job.summary === undefined
        ? {}
        : { summary: boundedText(job.summary, 320) }),
      ...(job.missingFacts === undefined
        ? {}
        : { missingFacts: job.missingFacts.slice(0, 8).map((item) => boundedText(item, 160)) }),
      ...(job.errorMessage === undefined
        ? {}
        : { errorMessage: boundedText(job.errorMessage, 320) }),
    };

    return {
      id: `reflex_design:${job.jobId}:${sequenceValue}`,
      sessionId,
      gameId: options.gameId,
      source: REFLEX_DESIGN_EVENT_SOURCE_ID,
      category: "cognition",
      type: eventType,
      urgency: "normal",
      summary: boundedText(summary, 600),
      timestamp: clock(),
      payload,
      sourceEpoch: REFLEX_DESIGN_EVENT_SOURCE_EPOCH,
      sourceEventId: String(sequenceValue),
      sequence: sequenceValue,
      handlingHint: "fast_wakeup",
    };
  };

  return {
    source,
    normalizerFor(sessionId) {
      return {
        normalize(raw) {
          return buildSignal(sessionId, raw);
        },
      };
    },
    emitResult(record) {
      if (
        listeners.size === 0 ||
        (record.status !== "completed" &&
          record.status !== "cannot_fulfill" &&
          record.status !== "failed")
      ) {
        return false;
      }
      sequence += 1;
      const raw = { reflexDesignResult: record, sequence };
      for (const listener of listeners) {
        listener(raw);
      }
      return true;
    },
  };
}

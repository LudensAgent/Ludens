/**
 * Agent-authored standing responses (F3-T5, decision D9).
 *
 * The Agent may register `event facts -> one exact SkillRef + inputs` with a
 * validity window, trigger limit and cooldown. The composition executes the
 * recorded order and reports the factual result back to the Agent. Orders can
 * only be created through the Agent tools; operators, adapters and the host
 * have no creation path. Orders never trigger another order.
 */

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { SkillRef } from "@ludens/capabilities/contracts";
import type { GameSignal } from "@ludens/core/events";
import { errorMessage } from "@ludens/core/protocol";
import type { RegisteredTool } from "@ludens/core/tools";

import { createSerialQueue } from "@ludens/composition/packages/serialize";
import { assertSafePathSegment } from "@ludens/composition/path-segments";
import { readJsonFile, writeJsonAtomic } from "@ludens/composition/json-store";

export const REFLEX_TOOL_NAMES = {
  set: "reflex__set",
  clear: "reflex__clear",
  list: "reflex__list",
} as const;

export const REFLEX_FIELDS = [
  "type",
  "source",
  "category",
  "urgency",
  "timestamp",
  "coalesceKey",
  "summary",
] as const;
export const REFLEX_OPERATORS = ["eq", "ne", "lt", "gt", "in", "exists"] as const;

export type ReflexTopLevelField = (typeof REFLEX_FIELDS)[number];
export type ReflexPayloadField = `payload.${string}`;
export type ReflexField = ReflexTopLevelField | ReflexPayloadField;
export type ReflexOperator = (typeof REFLEX_OPERATORS)[number];

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const PAYLOAD_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const MAX_PAYLOAD_DEPTH = 4;
const MAX_FIELD_LENGTH = 128;
const MAX_INPUT_DEPTH = 6;
const MAX_NOTE_CHARS = 200;

export interface ReflexCondition {
  readonly field: ReflexField;
  readonly op: ReflexOperator;
  readonly value?: string | number | boolean | readonly string[];
}

export interface StandingOrder {
  readonly id: string;
  readonly eventType: string;
  readonly conditions: readonly ReflexCondition[];
  readonly skill: SkillRef;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly interruptActive?: boolean;
  /** Optional Agent-authored label explaining why this standing order exists. */
  readonly note?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly maxTriggers: number;
  readonly cooldownSeconds: number;
  readonly triggerCount: number;
  /** Accepted triggers that preempted at least one active execution. */
  readonly preemptedCount?: number;
  readonly lastPreemptedAt?: number;
  readonly rejectedCount?: number;
  readonly expiryNotifiedAt?: number;
  readonly lastTriggeredAt?: number;
}

export class ReflexError extends Error {
  readonly code:
    | "invalid_input"
    | "non_agent_source"
    | "corrupt"
    | "not_found"
    | "limit";

  constructor(code: ReflexError["code"], message: string) {
    super(message);
    this.name = "ReflexError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new ReflexError("invalid_input", message);
}

/** Returns true when `field` is a whitelisted top-level or bounded `payload.*` signal path. */
export function isAllowedSignalField(field: string): field is ReflexField {
  if ((REFLEX_FIELDS as readonly string[]).includes(field)) {
    return true;
  }
  if (!field.startsWith("payload.") || field.length > MAX_FIELD_LENGTH) {
    return false;
  }
  const segments = field.slice("payload.".length).split(".");
  if (segments.length === 0 || segments.length > MAX_PAYLOAD_DEPTH) {
    return false;
  }
  return segments.every(
    (segment) =>
      PAYLOAD_SEGMENT_PATTERN.test(segment) &&
      !FORBIDDEN_PATH_SEGMENTS.has(segment)
  );
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isEventBinding(
  value: unknown
): value is { readonly $event: ReflexField } {
  if (!isRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === "$event" &&
    typeof value.$event === "string" &&
    isAllowedSignalField(value.$event)
  );
}

function hasEventBinding(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }
  return (
    isEventBinding(value) ||
    (depth < MAX_INPUT_DEPTH &&
      Object.values(value).some((child) => hasEventBinding(child, depth + 1)))
  );
}

function validateInputNode(value: unknown, path: string, depth: number): void {
  if (depth > MAX_INPUT_DEPTH) {
    invalid(`${path} exceeds maximum nesting depth (${MAX_INPUT_DEPTH})`);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      validateInputNode(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
      invalid(`${path}.${key} is not allowed`);
    }
  }
  if (hasOwn(value, "$event")) {
    if (keys.length !== 1) {
      invalid(`${path} with $event must not contain sibling properties`);
    }
    if (typeof value.$event !== "string" || !isAllowedSignalField(value.$event)) {
      invalid(`${path}.$event must reference an allowed signal field`);
    }
    return;
  }
  for (const key of keys) {
    validateInputNode(value[key], `${path}.${key}`, depth + 1);
  }
}

/** Validates standing-order inputs, including any `{ "$event": "<field>" }` bindings. */
export function validateOrderInputs(
  value: unknown
): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) {
    invalid("inputs must be an object");
  }
  validateInputNode(value, "inputs", 0);
  return value;
}

function assertCondition(value: unknown, index: number): ReflexCondition {
  if (!isRecord(value)) {
    invalid(`conditions[${index}] must be an object`);
  }
  if (typeof value.field !== "string" || !isAllowedSignalField(value.field)) {
    invalid(`conditions[${index}].field is not allowed`);
  }
  if (
    typeof value.op !== "string" ||
    !(REFLEX_OPERATORS as readonly string[]).includes(value.op)
  ) {
    invalid(`conditions[${index}].op is not allowed`);
  }
  const op = value.op as ReflexOperator;
  if (op === "exists") {
    if (typeof value.value !== "boolean") {
      invalid(`conditions[${index}].value must be a boolean for exists`);
    }
    return { field: value.field, op, value: value.value };
  }
  if (op === "in") {
    if (
      !Array.isArray(value.value) ||
      !value.value.every((entry): entry is string => typeof entry === "string")
    ) {
      invalid(`conditions[${index}].value must be a string array for in`);
    }
    return { field: value.field, op, value: value.value };
  }
  if (
    typeof value.value !== "string" &&
    typeof value.value !== "number" &&
    typeof value.value !== "boolean"
  ) {
    invalid(`conditions[${index}].value must be a primitive`);
  }
  if (
    (op === "lt" || op === "gt") &&
    typeof value.value !== "number"
  ) {
    invalid(`conditions[${index}].value must be a number for ${op}`);
  }
  return { field: value.field, op, value: value.value };
}

/** Validates a condition list once at the tool boundary. */
export function validateConditions(value: unknown): readonly ReflexCondition[] {
  if (!Array.isArray(value)) {
    invalid("conditions must be an array");
  }
  if (value.length > 8) {
    invalid("conditions must contain at most 8 entries");
  }
  return value.map((entry, index) => assertCondition(entry, index));
}

function signalField(signal: GameSignal, field: ReflexField): unknown {
  if (!field.startsWith("payload.")) {
    return signal[field as ReflexTopLevelField];
  }
  const segments = field.slice("payload.".length).split(".");
  let current: unknown = signal.payload;
  for (const segment of segments) {
    if (!isRecord(current) || !hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

export type ResolvedOrderInputsResult =
  | {
      readonly ok: true;
      readonly inputs: Readonly<Record<string, unknown>>;
    }
  | {
      readonly ok: false;
      readonly missingPath: string;
    };

function resolveInputNode(
  value: unknown,
  signal: GameSignal,
  depth: number
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly missingPath: string } {
  if (depth > MAX_INPUT_DEPTH) {
    return { ok: true, value };
  }
  if (isEventBinding(value)) {
    const resolved = signalField(signal, value.$event);
    if (resolved === undefined || resolved === null) {
      return { ok: false, missingPath: value.$event };
    }
    return { ok: true, value: resolved };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const resolved = resolveInputNode(item, signal, depth + 1);
      if (!resolved.ok) {
        return resolved;
      }
      out.push(resolved.value);
    }
    return { ok: true, value: out };
  }
  if (!isRecord(value)) {
    return { ok: true, value };
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const resolved = resolveInputNode(entry, signal, depth + 1);
    if (!resolved.ok) {
      return resolved;
    }
    out[key] = resolved.value;
  }
  return { ok: true, value: out };
}

/**
 * Resolves `{ "$event": "<field>" }` bindings inside standing-order inputs
 * against the triggering GameSignal. Fails closed when a bound field is
 * absent or null rather than fabricating a fallback value.
 */
export function resolveOrderInputs(
  inputs: Readonly<Record<string, unknown>>,
  signal: GameSignal
): ResolvedOrderInputsResult {
  const resolved = resolveInputNode(inputs, signal, 0);
  if (!resolved.ok) {
    return resolved;
  }
  return {
    ok: true,
    inputs: resolved.value as Readonly<Record<string, unknown>>,
  };
}

function matchesCondition(signal: GameSignal, condition: ReflexCondition): boolean {
  const current = signalField(signal, condition.field);
  switch (condition.op) {
    case "exists":
      return (current !== undefined) === condition.value;
    case "eq":
      return current === condition.value;
    case "ne":
      return current !== condition.value;
    case "lt":
      return typeof current === "number" &&
        typeof condition.value === "number" &&
        current < condition.value;
    case "gt":
      return typeof current === "number" &&
        typeof condition.value === "number" &&
        current > condition.value;
    case "in":
      return (
        typeof current === "string" &&
        Array.isArray(condition.value) &&
        condition.value.includes(current)
      );
  }
}

export function matchesOrder(
  order: StandingOrder,
  signal: GameSignal,
  now: number
): boolean {
  if (now >= order.expiresAt) {
    return false;
  }
  if (order.triggerCount >= order.maxTriggers) {
    return false;
  }
  if (
    order.lastTriggeredAt !== undefined &&
    now < order.lastTriggeredAt + order.cooldownSeconds * 1_000
  ) {
    return false;
  }
  if (signal.type !== order.eventType) {
    return false;
  }
  return order.conditions.every((condition) =>
    matchesCondition(signal, condition)
  );
}

export interface ReflexStoreOptions {
  readonly dataDir: string;
}

export interface ReflexStore {
  list(sessionKey: string): Promise<readonly StandingOrder[]>;
  /** Only the Agent tool may create orders. */
  create(
    sessionKey: string,
    order: StandingOrder,
    origin: "agent_tool"
  ): Promise<StandingOrder>;
  update(sessionKey: string, order: StandingOrder): Promise<StandingOrder>;
  /** Records one dispatch attempt. Only accepted starts spend a trigger and start cooldown. */
  recordTrigger(
    sessionKey: string,
    orderId: string,
    at: number,
    outcome?: ReflexExecutionResult["kind"],
    preempted?: boolean
  ): Promise<StandingOrder | null>;
  markExpired(sessionKey: string, orderId: string, at: number): Promise<StandingOrder | null>;
  remove(sessionKey: string, orderId: string): Promise<boolean>;
}

function parseOrder(value: unknown): StandingOrder {
  if (!isRecord(value)) {
    throw new ReflexError("corrupt", "standing order is not an object");
  }
  const conditions = validateConditions(value.conditions);
  const skill = value.skill;
  if (!isRecord(skill)) {
    throw new ReflexError("corrupt", "standing order skill is invalid");
  }
  let inputs: Readonly<Record<string, unknown>>;
  try {
    inputs = validateOrderInputs(value.inputs);
  } catch {
    throw new ReflexError("corrupt", "standing order inputs are invalid");
  }
  if (
    value.interruptActive !== undefined &&
    typeof value.interruptActive !== "boolean"
  ) {
    throw new ReflexError("corrupt", "standing order interruptActive is invalid");
  }
  const numeric = (field: string): number => {
    const entry = value[field];
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw new ReflexError("corrupt", `standing order ${field} is invalid`);
    }
    return entry;
  };
  const id = value.id;
  const eventType = value.eventType;
  if (typeof id !== "string" || id.length === 0) {
    throw new ReflexError("corrupt", "standing order id is invalid");
  }
  if (typeof eventType !== "string" || eventType.length === 0) {
    throw new ReflexError("corrupt", "standing order eventType is invalid");
  }
  const count = (field: string) => {
    const entry = numeric(field);
    if (!Number.isSafeInteger(entry) || entry < 0) {
      throw new ReflexError("corrupt", `standing order ${field} is invalid`);
    }
    return entry;
  };
  const lastTriggeredAt =
    value.lastTriggeredAt === undefined
      ? undefined
      : numeric("lastTriggeredAt");
  const lastPreemptedAt =
    value.lastPreemptedAt === undefined
      ? undefined
      : numeric("lastPreemptedAt");
  const interruptActive = value.interruptActive;
  const note = value.note;
  if (
    note !== undefined &&
    (typeof note !== "string" || note.length > MAX_NOTE_CHARS)
  ) {
    throw new ReflexError("corrupt", "standing order note is invalid");
  }
  return {
    id,
    eventType,
    conditions,
    skill: skill as unknown as SkillRef,
    inputs,
    ...(interruptActive === undefined ? {} : { interruptActive }),
    ...(note === undefined || note.trim().length === 0 ? {} : { note: note.trim() }),
    createdAt: numeric("createdAt"),
    expiresAt: numeric("expiresAt"),
    maxTriggers: numeric("maxTriggers"),
    cooldownSeconds: numeric("cooldownSeconds"),
    triggerCount: count("triggerCount"),
    ...(value.preemptedCount === undefined ? {} : { preemptedCount: count("preemptedCount") }),
    ...(lastPreemptedAt === undefined ? {} : { lastPreemptedAt }),
    ...(value.rejectedCount === undefined ? {} : { rejectedCount: count("rejectedCount") }),
    ...(value.expiryNotifiedAt === undefined ? {} : { expiryNotifiedAt: numeric("expiryNotifiedAt") }),
    ...(lastTriggeredAt === undefined ? {} : { lastTriggeredAt }),
  };
}

export function createReflexStore(options: ReflexStoreOptions): ReflexStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw new ReflexError("invalid_input", "reflex store requires a dataDir");
  }
  const queue = createSerialQueue();
  const cache = new Map<string, { version: string; orders: StandingOrder[] }>();
  const pathFor = (sessionKey: string): string =>
    join(options.dataDir, "sessions", sessionKey, "reflex.json");
  const key = (value: string): string => assertSafePathSegment(value, "sessionKey");

  const read = async (sessionKey: string): Promise<StandingOrder[]> => {
    const path = pathFor(sessionKey);
    try {
      const file = await stat(path, { bigint: true });
      const version = `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
      const cached = cache.get(sessionKey);
      if (cached?.version === version) return structuredClone(cached.orders);
      const raw = await readJsonFile(path);
      if (raw != null && !Array.isArray(raw)) {
        throw new ReflexError("corrupt", `reflex ${sessionKey} is not an array`);
      }
      const orders = raw?.map(parseOrder) ?? [];
      cache.set(sessionKey, { version, orders });
      return structuredClone(orders);
    } catch (error) {
      cache.delete(sessionKey);
      if (isRecord(error) && error.code === "ENOENT") return [];
      if (error instanceof SyntaxError) {
        throw new ReflexError("corrupt", `reflex ${sessionKey} is not JSON`);
      }
      throw error;
    }
  };

  const write = async (
    sessionKey: string,
    orders: readonly StandingOrder[]
  ): Promise<void> => {
    await writeJsonAtomic(pathFor(sessionKey), orders);
    cache.delete(sessionKey);
  };
  const changeOrder = (rawSessionKey: string, orderId: string, change: (order: StandingOrder) => StandingOrder | null) =>
    queue.serialize(async () => {
      const sessionKey = key(rawSessionKey);
      const orders = await read(sessionKey);
      const index = orders.findIndex((order) => order.id === orderId);
      if (index < 0) return null;
      const updated = change(orders[index]);
      if (updated !== null) {
        orders[index] = updated;
        await write(sessionKey, orders);
      }
      return updated;
    });

  return {
    list(rawSessionKey) {
      return read(key(rawSessionKey));
    },
    create(rawSessionKey, order, origin) {
      if (origin !== "agent_tool") {
        return Promise.reject(
          new ReflexError(
            "non_agent_source",
            "standing orders can only be created by the Agent tool"
          )
        );
      }
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        if (orders.some((entry) => entry.id === order.id)) {
          invalid(`standing order ${order.id} already exists`);
        }
        const created = parseOrder(order);
        await write(sessionKey, [...orders, created]);
        return created;
      });
    },
    update(rawSessionKey, order) {
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        const index = orders.findIndex((entry) => entry.id === order.id);
        if (index < 0) {
          throw new ReflexError(
            "not_found",
            `standing order ${order.id} does not exist`
          );
        }
        const updated = parseOrder(order);
        const next = [...orders];
        next[index] = updated;
        await write(sessionKey, next);
        return updated;
      });
    },
    recordTrigger(sessionKey, orderId, at, outcome = "accepted", preempted = false) {
      return changeOrder(sessionKey, orderId, (order) => outcome === "accepted"
        ? {
            ...order,
            triggerCount: order.triggerCount + 1,
            lastTriggeredAt: at,
            ...(preempted ? { preemptedCount: (order.preemptedCount ?? 0) + 1, lastPreemptedAt: at } : {}),
          }
        : { ...order, rejectedCount: (order.rejectedCount ?? 0) + 1 });
    },
    markExpired(sessionKey, orderId, at) {
      return changeOrder(sessionKey, orderId, (order) =>
        order.expiryNotifiedAt === undefined && (at >= order.expiresAt || order.triggerCount >= order.maxTriggers)
          ? { ...order, expiryNotifiedAt: at }
          : null);
    },
    remove(rawSessionKey, orderId) {
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        const next = orders.filter((entry) => entry.id !== orderId);
        if (next.length === orders.length) {
          return false;
        }
        await write(sessionKey, next);
        return true;
      });
    },
  };
}

type StaticInputVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface ReflexToolOptions {
  readonly store: ReflexStore;
  readonly sessionKey: string;
  readonly clock?: () => number;
  readonly generateId?: () => string;
  /** Default cooldown when the Agent does not set one. */
  readonly defaultCooldownSeconds?: number;
  /** Optional resolver mapping a readable skillId or `sk_...` handle to its pinned SkillRef. */
  readonly resolveSkill?: (
    identifier: string
  ) => SkillRef | undefined | Promise<SkillRef | undefined>;
  /** Read-only check for inputs that do not depend on the triggering event. */
  readonly validateStaticInputs?: (
    skill: SkillRef,
    inputs: Readonly<Record<string, unknown>>
  ) => StaticInputVerdict | Promise<StaticInputVerdict>;
}

function skillRefOf(value: unknown): SkillRef {
  if (!isRecord(value)) {
    return invalid("skill must be an object or skill identifier");
  }
  for (const field of ["namespace", "skillId", "version", "contentHash"]) {
    if (typeof value[field] !== "string" || value[field].length === 0) {
      invalid(`skill.${field} must be a non-empty string`);
    }
  }
  return {
    namespace: value.namespace as string,
    skillId: value.skillId as string,
    version: value.version as string,
    contentHash: value.contentHash as string,
  };
}

async function resolveSkillArgument(
  value: unknown,
  resolveSkill: ReflexToolOptions["resolveSkill"]
): Promise<SkillRef> {
  const shorthand =
    typeof value === "string"
      ? { raw: value, label: "skill identifier" }
      : isRecord(value) &&
          Object.keys(value).length === 1 &&
          typeof value.skillId === "string"
        ? { raw: value.skillId, label: "skill.skillId" }
        : null;
  if (shorthand !== null) {
    const trimmed = shorthand.raw.trim();
    if (trimmed.length === 0) {
      invalid(`${shorthand.label} must be a non-empty string`);
    }
    const resolved = await resolveSkill?.(trimmed);
    if (resolved === undefined) {
      invalid(
        `unknown or ambiguous skill identifier "${trimmed}"; discover a skill via capability__list or pass a full SkillRef`
      );
    }
    return skillRefOf(resolved);
  }
  return skillRefOf(value);
}

/** Creates the Agent-only standing-response tools. */
export function createReflexTools(
  options: ReflexToolOptions
): readonly RegisteredTool[] {
  const clock = options.clock ?? Date.now;
  const generateId = options.generateId ?? (() => randomUUID());
  const base = {
    category: "cognition" as const,
    executionMode: "immediate" as const,
    sideEffect: "session" as const,
    availability: "available" as const,
    version: "1.0.0",
    permissions: [],
    timeoutMs: 5_000,
  };

  const set: RegisteredTool = {
    ...base,
    name: REFLEX_TOOL_NAMES.set,
    description:
      "Register an Agent-authorized standing response that runs one Skill on an eligible match at event ingress without waiting for a model turn. Enforces expiry, cooldown, and maxTriggers, and never chains or selects goals.",
    parameters: {
      type: "object",
      properties: {
        eventType: {
          type: "string",
          description:
            "Exact game event type string observed in event signals (for example from trigger=game_event:<type>).",
        },
        conditions: {
          type: "array",
          maxItems: 8,
          description:
            "Match top-level fields (including summary) or observed payload.<path> fields with 0-8 { field, op, value } conditions.",
          items: {
            type: "object",
            properties: {
              field: {
                type: "string",
                description: `One of ${REFLEX_FIELDS.join(", ")} or a payload.<path> field.`,
              },
              op: { type: "string", enum: REFLEX_OPERATORS },
              value: {
                description:
                  "String, number, or boolean for eq/ne, number for lt/gt, string array for in, boolean for exists.",
                oneOf: [
                  { type: "string" },
                  { type: "number" },
                  { type: "boolean" },
                  { type: "array", items: { type: "string" } },
                ],
              },
            },
            required: ["field", "op", "value"],
          },
        },
        skill: {
          description:
            "Skill name, sk_... handle, {skillId}, or full SkillRef.",
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                namespace: { type: "string" },
                skillId: { type: "string" },
                version: { type: "string" },
                contentHash: { type: "string" },
              },
              required: ["skillId"],
              additionalProperties: false,
            },
          ],
        },
        inputs: {
          type: "object",
          description:
            'Skill inputs with static values or { "$event": "payload.<field>" } bindings resolved from the triggering event (skipped if the bound field is absent).',
        },
        interruptActive: {
          type: "boolean",
          description:
            "Set true to preempt an in-flight action before this Skill runs. The default false leaves that action running and the reflex can be rejected as busy.",
        },
        expiresInSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 86_400,
          description:
            "Wall-clock validity window in seconds (1–86400, default 3600). Supports both short task-scoped windows and multi-hour or full-day (up to 86400s) standing rules across stages.",
        },
        maxTriggers: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description:
            "Maximum accepted starts before automatic expiry (1–100, default 5; rejected attempts do not spend a trigger). Set higher budgets (up to 100) for recurring long-lived standing rules.",
        },
        cooldownSeconds: {
          type: "integer",
          minimum: 0,
          maximum: 3_600,
          description:
            "Minimum seconds between accepted starts (0–3600, default 5 unless overridden by session config).",
        },
        note: {
          type: "string",
          maxLength: MAX_NOTE_CHARS,
          description:
            "Optional brief note describing the standing order's intent (up to 200 characters).",
        },
        description: {
          type: "string",
          maxLength: MAX_NOTE_CHARS,
          description:
            "Alias for note: optional brief description of the standing order (up to 200 characters).",
        },
      },
      required: ["eventType", "conditions", "skill", "inputs"],
      additionalProperties: false,
    },
    async handler(args) {
      try {
        if (typeof args.eventType !== "string" || args.eventType.length === 0) {
          invalid("eventType must be a non-empty string");
        }
        const conditions = validateConditions(args.conditions);
        if (conditions.some(({ field }) => field === "payload.summary")) {
          invalid("Use the top-level field 'summary' for the event summary.");
        }
        const skill = await resolveSkillArgument(
          args.skill,
          options.resolveSkill
        );
        const inputs = validateOrderInputs(args.inputs);
        if (
          args.interruptActive !== undefined &&
          typeof args.interruptActive !== "boolean"
        ) {
          invalid("interruptActive must be a boolean");
        }
        const rawNote = args.note ?? args.description;
        let note: string | undefined;
        if (rawNote !== undefined) {
          if (typeof rawNote !== "string" || rawNote.length > MAX_NOTE_CHARS) {
            invalid(`note/description must be a string of at most ${MAX_NOTE_CHARS} characters`);
          }
          const trimmed = rawNote.trim();
          if (trimmed.length > 0) {
            note = trimmed;
          }
        }
        const expiresInSeconds =
          typeof args.expiresInSeconds === "number"
            ? args.expiresInSeconds
            : 3_600;
        const maxTriggers =
          typeof args.maxTriggers === "number" ? args.maxTriggers : 5;
        const cooldownSeconds =
          typeof args.cooldownSeconds === "number"
            ? args.cooldownSeconds
            : (options.defaultCooldownSeconds ?? 5);
        if (
          !Number.isSafeInteger(expiresInSeconds) ||
          expiresInSeconds < 1 ||
          expiresInSeconds > 86_400
        ) {
          invalid("expiresInSeconds must be an integer between 1 and 86400");
        }
        if (
          !Number.isSafeInteger(maxTriggers) ||
          maxTriggers < 1 ||
          maxTriggers > 100
        ) {
          invalid("maxTriggers must be an integer between 1 and 100");
        }
        if (
          !Number.isSafeInteger(cooldownSeconds) ||
          cooldownSeconds < 0 ||
          cooldownSeconds > 3_600
        ) {
          invalid("cooldownSeconds must be an integer between 0 and 3600");
        }
        if (options.validateStaticInputs !== undefined && !hasEventBinding(inputs)) {
          let verdict: StaticInputVerdict;
          try {
            verdict = await options.validateStaticInputs(skill, inputs);
          } catch (error) {
            return {
              status: "failed",
              content: `could not validate static inputs for ${skill.skillId}: ${errorMessage(error)}`,
              metadata: { errorCode: "handler_error" },
            };
          }
          if (!verdict.ok) {
            return {
              status: "failed",
              content: `invalid static inputs for ${skill.skillId}: ${verdict.message} (if a required input comes from the triggering event, bind it with { "$event": "payload.<field>" })`,
              metadata: { errorCode: "invalid_arguments" },
            };
          }
        }
        const now = clock();
        const order: StandingOrder = {
          id: generateId(),
          eventType: args.eventType,
          conditions,
          skill,
          inputs,
          ...(args.interruptActive === true ? { interruptActive: true } : {}),
          ...(note === undefined ? {} : { note }),
          createdAt: now,
          expiresAt: now + expiresInSeconds * 1_000,
          maxTriggers,
          cooldownSeconds,
          triggerCount: 0,
        };
        const created = await options.store.create(
          options.sessionKey,
          order,
          "agent_tool"
        );
        return {
          status: "completed",
          content: JSON.stringify({ order: created }),
          metadata: { orderId: created.id },
        };
      } catch (error) {
        if (error instanceof ReflexError) {
          return {
            status: "failed",
            content: error.message,
            metadata: { errorCode: error.code },
          };
        }
        throw error;
      }
    },
  };

  const clear: RegisteredTool = {
    ...base,
    name: REFLEX_TOOL_NAMES.clear,
    description: "Remove one of your standing responses.",
    parameters: {
      type: "object",
      properties: { orderId: { type: "string" } },
      required: ["orderId"],
      additionalProperties: false,
    },
    async handler(args) {
      if (typeof args.orderId !== "string" || args.orderId.length === 0) {
        return {
          status: "failed",
          content: "orderId must be a non-empty string",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      const removed = await options.store.remove(
        options.sessionKey,
        args.orderId
      );
      return removed
        ? { status: "completed", content: JSON.stringify({ removed: true }) }
        : {
            status: "failed",
            content: `standing order ${args.orderId} does not exist`,
            metadata: { errorCode: "not_found" },
          };
    },
  };

  const list: RegisteredTool = {
    ...base,
    name: REFLEX_TOOL_NAMES.list,
    description: "List your standing responses and their trigger and preemption counts.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler() {
      const orders = await options.store.list(options.sessionKey);
      return {
        status: "completed",
        content: JSON.stringify({
          orders: orders.map(order => ({ ...order, preemptedCount: order.preemptedCount ?? 0 })),
        }),
      };
    },
  };
  return [set, clear, list];
}

export type ReflexExecutionResult =
  | {
      readonly kind: "accepted";
      /** The dispatcher confirmed a preemption of active work for this start. */
      readonly preempted?: boolean;
      readonly executionId?: string;
      readonly status?: string;
      readonly summary?: string;
    }
  | {
      readonly kind: "rejected";
      readonly executionId?: string;
      readonly code: string;
      readonly reason: string;
    };

export interface StandingOrderTriggerNotice {
  readonly id: string;
  readonly kind: "event";
  readonly source: "reflex_result";
  readonly summary: string;
  readonly createdAt: number;
  /** Typed control fact; never inferred from `summary`. */
  readonly outcome: "started" | "not_started" | "expired";
  readonly preempted?: true;
  readonly preemptedCount?: number;
}

export interface ReflexEngineOptions {
  readonly sessionKey: string;
  readonly store: ReflexStore;
  readonly execute: (
    order: StandingOrder,
    triggerIndex: number,
    resolvedInputs: Readonly<Record<string, unknown>>,
    signal: GameSignal
  ) => Promise<ReflexExecutionResult>;
  /** Factual notice for the Agent (the Driver decides when to think). */
  readonly onNotice: (notice: StandingOrderTriggerNotice) => void;
  readonly clock?: () => number;
  /** True while a standing-order execution is still running. */
  readonly isExecutionInFlight?: () => boolean;
}

export interface ReflexEngine {
  handleSignal(signal: GameSignal): Promise<void>;
}

export function createReflexEngine(
  options: ReflexEngineOptions
): ReflexEngine {
  const clock = options.clock ?? Date.now;
  const inFlight = new Set<string>();
  const seen = new Set<string>();
  let executing = 0;
  const notifyExpiry = async (order: StandingOrder, at: number) => {
    if (order.expiryNotifiedAt !== undefined || (at < order.expiresAt && order.triggerCount < order.maxTriggers)) return;
    const expired = await options.store.markExpired(options.sessionKey, order.id, at);
    if (expired === null) return;
    options.onNotice({
      id: `reflex:${order.id}:expired`,
      kind: "event",
      source: "reflex_result",
      outcome: "expired",
      summary: JSON.stringify({
        fact: "ludens.reflex.expired",
        orderId: order.id,
        reason: expired.triggerCount >= expired.maxTriggers ? "maxTriggers" : "expiresAt",
        eventType: expired.eventType,
        triggerCount: expired.triggerCount,
      }),
      createdAt: at,
    });
  };
  return {
    async handleSignal(signal) {
      if (seen.has(signal.id)) return;
      // An in-flight standing order suppresses dispatch but still permits expiry notices.
      const suppressDispatch = executing > 0 || options.isExecutionInFlight?.() === true;
      seen.add(signal.id);
      if (seen.size > 512) {
        seen.delete(seen.values().next().value as string);
      }
      const now = clock();
      const orders = await options.store.list(options.sessionKey);
      for (const order of orders) {
        if (now >= order.expiresAt || order.triggerCount >= order.maxTriggers) {
          await notifyExpiry(order, now);
          continue;
        }
        if (suppressDispatch || inFlight.has(order.id) || !matchesOrder(order, signal, now)) {
          continue;
        }
        inFlight.add(order.id);
        try {
          const triggerIndex = order.triggerCount + (order.rejectedCount ?? 0) + 1;
          const bound = resolveOrderInputs(order.inputs, signal);
          let result: ReflexExecutionResult;
          if (!bound.ok) {
            result = {
              kind: "rejected",
              code: "missing_event_field",
              reason: `event field ${bound.missingPath} was absent`,
            };
          } else {
            executing += 1;
            try {
              result = await options.execute(order, triggerIndex, bound.inputs, signal);
            } catch (error) {
              result = {
                kind: "rejected",
                code: "execution_error",
                reason:
                  error instanceof Error ? error.message : String(error),
              };
            } finally {
              executing -= 1;
            }
          }
          if (result.kind === "accepted" && result.status === "rejected") {
            result = {
              kind: "rejected",
              code: "rejected",
              reason: result.summary ?? "Execution rejected",
              ...(result.executionId === undefined ? {} : { executionId: result.executionId }),
            };
          }
          const at = clock();
          const preempted = result.kind === "accepted" && result.preempted === true;
          const updated = await options.store.recordTrigger(
            options.sessionKey,
            order.id,
            at,
            result.kind,
            preempted
          );
          const preemption = preempted
            ? {
                preempted: true as const,
                preemptedCount: updated?.preemptedCount ?? (order.preemptedCount ?? 0) + 1,
              }
            : {};
          options.onNotice({
            id: `reflex:${order.id}:${triggerIndex}`,
            kind: "event",
            source: "reflex_result",
            ...preemption,
            summary: JSON.stringify(
              result.kind === "accepted"
                ? {
                    fact: "standing_order_started",
                    actor: "agent_standing_order",
                    orderId: order.id,
                    triggerCount: updated?.triggerCount ?? order.triggerCount + 1,
                    ...preemption,
                    executionId: result.executionId ?? null,
                    status: result.status ?? null,
                    summary: result.summary ?? null,
                  }
                : {
                    fact: "standing_order_not_started",
                    actor: "agent_standing_order",
                    orderId: order.id,
                    triggerCount: updated?.triggerCount ?? order.triggerCount,
                    rejectedCount: updated?.rejectedCount ?? (order.rejectedCount ?? 0) + 1,
                    executionId: result.executionId ?? null,
                    code: result.code,
                    reason: result.reason,
                  }
            ),
            createdAt: at,
            outcome:
              result.kind === "accepted" ? "started" : "not_started",
          });
          if (updated !== null) await notifyExpiry(updated, at);
        } finally {
          inFlight.delete(order.id);
        }
      }
    },
  };
}

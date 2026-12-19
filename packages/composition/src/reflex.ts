/**
 * Agent-authored standing responses (F3-T5, decision D9; upgraded to L6.3 IR).
 *
 * The Agent delegates natural-language reaction intents to `reflex__design`,
 * which compiles static, bounded Event + L6.3 IR standing orders (legacy
 * single-Skill orders remain readable and executable for persistence
 * compatibility). The composition executes the recorded order on event ingress
 * and reports factual results back to the Agent. Orders can only be created
 * through Agent-authorized tools (`origin: "agent_tool"`); operators, adapters,
 * and hosts have no creation path. Orders never trigger another order.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import type { SkillIrDocument } from "@ludensagent/capabilities/ir/types";
import {
  readSkillDataSchema,
  type SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import type { GameSignal } from "@ludensagent/core/events";
import type { RegisteredTool } from "@ludensagent/core/tools";

import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import { assertSafePathSegment } from "@ludensagent/composition/path-segments";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import {
  computeOnlineElapsedMs,
  type OfflineTimeInterval,
} from "@ludensagent/composition/goal-progress";

export const REFLEX_TOOL_NAMES = {
  design: "reflex__design",
  clear: "reflex__clear",
  list: "reflex__list",
} as const;

export const MAX_ACTIVE_STANDING_ORDERS = 8;
export const MAX_RETAINED_EXPIRED_STANDING_ORDERS = 20;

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
export type ReflexObjectSchema = Extract<SkillDataSchema, { readonly type: "object" }>;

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
  /** Legacy single-Skill execution target (mutually exclusive with `program`). */
  readonly skill?: SkillRef;
  /** Legacy single-Skill inputs with optional `{ "$event": "<field>" }` bindings. */
  readonly inputs?: Readonly<Record<string, unknown>>;
  /** Compiled bounded L6.3 IR program executed in-process by L4 `interpretSkillIr`. */
  readonly program?: SkillIrDocument;
  /** Event-level object schema that `program` was statically type-checked against. */
  readonly eventInputSchema?: ReflexObjectSchema;
  /** Concise list of Skill IDs referenced by `program` for display and telemetry. */
  readonly summarySkills?: readonly string[];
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
      !FORBIDDEN_PATH_SEGMENTS.has(segment),
  );
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isEventBinding(
  value: unknown,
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
  value: unknown,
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
  if ((op === "lt" || op === "gt") && typeof value.value !== "number") {
    invalid(`conditions[${index}].value must be a number for ${op}`);
  }
  return { field: value.field, op, value: value.value };
}

/** Validates a condition list once at the owning boundary. */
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

function sanitizeInputValue(
  value: unknown,
  stripNulls: boolean,
  depth = 0,
): unknown {
  if (typeof value === "number") {
    return Object.is(value, -0) ? 0 : value;
  }
  if (depth > MAX_INPUT_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeInputValue(entry, stripNulls, depth + 1));
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (stripNulls && (v === undefined || v === null)) {
      continue;
    }
    out[k] = sanitizeInputValue(v, stripNulls, depth + 1);
  }
  return out;
}

/**
 * Projects a GameSignal into the bounded root `inputs` record expected by
 * IR-backed standing orders. Optional null/undefined payload properties are
 * omitted so strict `validateDataValue` matches `optional` schema fields, and
 * IEEE-754 `-0` values are normalized to `+0`.
 */
export function signalToIrInputs(
  signal: GameSignal,
): Readonly<Record<string, unknown>> {
  const payload = isRecord(signal.payload)
    ? sanitizeInputValue(signal.payload, true)
    : {};
  return {
    type: signal.type,
    source: signal.source,
    category: signal.category,
    urgency: signal.urgency,
    summary: signal.summary,
    timestamp: Object.is(signal.timestamp, -0) ? 0 : signal.timestamp,
    ...(signal.coalesceKey === undefined ? {} : { coalesceKey: signal.coalesceKey }),
    payload,
  };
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
  depth: number,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly missingPath: string } {
  if (depth > MAX_INPUT_DEPTH) {
    return { ok: true, value };
  }
  if (isEventBinding(value)) {
    const resolved = signalField(signal, value.$event);
    if (resolved === undefined || resolved === null) {
      return { ok: false, missingPath: value.$event };
    }
    return { ok: true, value: sanitizeInputValue(resolved, false, depth) };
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
    return { ok: true, value: sanitizeInputValue(value, false, depth) };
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
 * Resolves `{ "$event": "<field>" }` bindings inside legacy single-Skill
 * standing-order inputs against the triggering GameSignal. Fails closed when a
 * bound field is absent or null rather than fabricating a fallback value.
 */
export function resolveOrderInputs(
  inputs: Readonly<Record<string, unknown>>,
  signal: GameSignal,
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
      return (current !== undefined && current !== null) === condition.value;
    case "eq":
      return current === condition.value;
    case "ne":
      return current !== condition.value;
    case "lt":
      return (
        typeof current === "number" &&
        typeof condition.value === "number" &&
        current < condition.value
      );
    case "gt":
      return (
        typeof current === "number" &&
        typeof condition.value === "number" &&
        current > condition.value
      );
    case "in":
      return (
        typeof current === "string" &&
        Array.isArray(condition.value) &&
        condition.value.includes(current)
      );
  }
}

/**
 * Returns remaining TTL milliseconds for a standing order, counting only
 * online time when unobserved (offline/paused) intervals are provided.
 */
export function standingOrderRemainingMs(
  order: Pick<StandingOrder, "expiresAt"> & { readonly createdAt?: number },
  now: number,
  unobservedIntervals?: readonly OfflineTimeInterval[],
): number {
  if (!unobservedIntervals?.length || order.createdAt === undefined) {
    return Math.max(0, order.expiresAt - now);
  }
  const ttlMs = Math.max(0, order.expiresAt - order.createdAt);
  return Math.max(
    0,
    ttlMs - computeOnlineElapsedMs(order.createdAt, now, unobservedIntervals),
  );
}

/** Returns true when a standing order has neither expired by online time nor exhausted its trigger cap. */
export function isStandingOrderActive(
  order: Pick<StandingOrder, "expiresAt" | "triggerCount" | "maxTriggers"> & {
    readonly createdAt?: number;
  },
  now: number,
  unobservedIntervals?: readonly OfflineTimeInterval[],
): boolean {
  return (
    standingOrderRemainingMs(order, now, unobservedIntervals) > 0 &&
    order.triggerCount < order.maxTriggers
  );
}

export function matchesOrder(
  order: StandingOrder,
  signal: GameSignal,
  now: number,
  unobservedIntervals?: readonly OfflineTimeInterval[],
): boolean {
  if (!isStandingOrderActive(order, now, unobservedIntervals)) {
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
  return order.conditions.every((condition) => matchesCondition(signal, condition));
}

export interface ReflexStoreOptions {
  readonly dataDir: string;
  readonly clock?: () => number;
  readonly maxActiveOrders?: number;
  readonly maxRetainedExpiredOrders?: number;
  /** Optional provider of offline/paused intervals excluded from standing-order TTL. */
  readonly readUnobservedIntervals?: (
    sessionKey: string,
  ) => readonly OfflineTimeInterval[] | undefined;
}

export interface ReplaceStandingOrdersInput {
  readonly removeIds: readonly string[];
  readonly createOrders: readonly StandingOrder[];
}

export interface ReplaceStandingOrdersResult {
  readonly removedIds: readonly string[];
  readonly createdOrders: readonly StandingOrder[];
}

export interface RemoveStandingOrdersResult {
  readonly removedIds: readonly string[];
  readonly missingIds: readonly string[];
}

export interface ReflexStore {
  list(sessionKey: string): Promise<readonly StandingOrder[]>;
  /** Only Agent-authorized tools may create orders. */
  create(
    sessionKey: string,
    order: StandingOrder,
    origin: "agent_tool",
    unobservedIntervals?: readonly OfflineTimeInterval[],
  ): Promise<StandingOrder>;
  /** Atomically removes replaced order IDs and installs newly compiled orders. */
  replaceOrders(
    sessionKey: string,
    input: ReplaceStandingOrdersInput,
    origin: "agent_tool",
    unobservedIntervals?: readonly OfflineTimeInterval[],
  ): Promise<ReplaceStandingOrdersResult>;
  update(sessionKey: string, order: StandingOrder): Promise<StandingOrder>;
  /** Records one dispatch attempt. Only accepted starts spend a trigger and start cooldown. */
  recordTrigger(
    sessionKey: string,
    orderId: string,
    at: number,
    outcome?: ReflexExecutionResult["kind"],
    preempted?: boolean,
  ): Promise<StandingOrder | null>;
  markExpired(
    sessionKey: string,
    orderId: string,
    at: number,
    unobservedIntervals?: readonly OfflineTimeInterval[],
  ): Promise<StandingOrder | null>;
  remove(sessionKey: string, orderId: string): Promise<boolean>;
  /** Atomically removes multiple orders by ID and reports removed vs missing IDs. */
  removeMany(
    sessionKey: string,
    orderIds: readonly string[],
  ): Promise<RemoveStandingOrdersResult>;
  /** Atomically removes all currently active orders at `at` (default store clock), keeping expired history. */
  clearActive(
    sessionKey: string,
    at?: number,
    unobservedIntervals?: readonly OfflineTimeInterval[],
  ): Promise<readonly string[]>;
}

function parseSkillRefForStore(value: unknown): SkillRef {
  if (!isRecord(value)) {
    throw new ReflexError("corrupt", "standing order skill is invalid");
  }
  for (const field of ["namespace", "skillId", "version", "contentHash"]) {
    if (typeof value[field] !== "string" || value[field].length === 0) {
      throw new ReflexError("corrupt", `standing order skill.${field} is invalid`);
    }
  }
  return {
    namespace: value.namespace as string,
    skillId: value.skillId as string,
    version: value.version as string,
    contentHash: value.contentHash as string,
  };
}

function parseOrder(value: unknown): StandingOrder {
  if (!isRecord(value)) {
    throw new ReflexError("corrupt", "standing order is not an object");
  }
  const conditions = validateConditions(value.conditions);
  const hasProgram = value.program !== undefined;
  const hasSkill = value.skill !== undefined;
  if (hasProgram === hasSkill) {
    throw new ReflexError(
      "corrupt",
      "standing order must specify exactly one of skill or program",
    );
  }

  let skill: SkillRef | undefined;
  let inputs: Readonly<Record<string, unknown>> | undefined;
  let program: SkillIrDocument | undefined;
  let eventInputSchema: ReflexObjectSchema | undefined;
  let summarySkills: readonly string[] | undefined;

  if (hasSkill) {
    skill = parseSkillRefForStore(value.skill);
    try {
      inputs = validateOrderInputs(value.inputs);
    } catch {
      throw new ReflexError("corrupt", "standing order inputs are invalid");
    }
  } else {
    if (!isRecord(value.program)) {
      throw new ReflexError("corrupt", "standing order program is invalid");
    }
    const parsedIr = parseSkillIr(JSON.stringify(value.program));
    if (!parsedIr.ok) {
      throw new ReflexError("corrupt", "standing order program failed IR parsing");
    }
    program = parsedIr.document;
    try {
      const schema = readSkillDataSchema(value.eventInputSchema, "eventInputSchema");
      if (schema.type !== "object") {
        throw new Error("eventInputSchema must be an object schema");
      }
      eventInputSchema = schema;
    } catch {
      throw new ReflexError("corrupt", "standing order eventInputSchema is invalid");
    }
    if (value.summarySkills !== undefined) {
      if (
        !Array.isArray(value.summarySkills) ||
        !value.summarySkills.every((s): s is string => typeof s === "string" && s.length > 0)
      ) {
        throw new ReflexError("corrupt", "standing order summarySkills is invalid");
      }
      summarySkills = [...value.summarySkills];
    }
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
    value.lastTriggeredAt === undefined ? undefined : numeric("lastTriggeredAt");
  const lastPreemptedAt =
    value.lastPreemptedAt === undefined ? undefined : numeric("lastPreemptedAt");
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
    ...(skill === undefined ? {} : { skill }),
    ...(inputs === undefined ? {} : { inputs }),
    ...(program === undefined ? {} : { program }),
    ...(eventInputSchema === undefined ? {} : { eventInputSchema }),
    ...(summarySkills === undefined ? {} : { summarySkills }),
    ...(interruptActive === undefined ? {} : { interruptActive }),
    ...(note === undefined || note.trim().length === 0 ? {} : { note: note.trim() }),
    createdAt: numeric("createdAt"),
    expiresAt: numeric("expiresAt"),
    maxTriggers: numeric("maxTriggers"),
    cooldownSeconds: numeric("cooldownSeconds"),
    triggerCount: count("triggerCount"),
    ...(value.preemptedCount === undefined
      ? {}
      : { preemptedCount: count("preemptedCount") }),
    ...(lastPreemptedAt === undefined ? {} : { lastPreemptedAt }),
    ...(value.rejectedCount === undefined
      ? {}
      : { rejectedCount: count("rejectedCount") }),
    ...(value.expiryNotifiedAt === undefined
      ? {}
      : { expiryNotifiedAt: numeric("expiryNotifiedAt") }),
    ...(lastTriggeredAt === undefined ? {} : { lastTriggeredAt }),
  };
}

/** Returns a concise human-readable label for an order's target Skill(s). */
export function standingOrderSkillLabel(order: StandingOrder): string {
  if (order.skill !== undefined) {
    return order.skill.skillId;
  }
  if (order.summarySkills !== undefined && order.summarySkills.length > 0) {
    return order.summarySkills.join("+");
  }
  return "reflex.ir";
}

function expiredOrderRecency(order: StandingOrder): number {
  const triggerExpired = order.triggerCount >= order.maxTriggers;
  return triggerExpired
    ? Math.max(
        order.expiryNotifiedAt ?? 0,
        order.lastTriggeredAt ?? 0,
        order.createdAt,
      )
    : Math.max(
        order.expiryNotifiedAt ?? 0,
        order.expiresAt,
        order.lastTriggeredAt ?? 0,
        order.createdAt,
      );
}

function rankExpiredOrders(
  orders: readonly StandingOrder[],
  now: number,
  protectedIds?: ReadonlySet<string>,
  unobservedIntervals?: readonly OfflineTimeInterval[],
): readonly StandingOrder[] {
  const expired: Array<{
    readonly order: StandingOrder;
    readonly index: number;
    readonly recency: number;
  }> = [];
  for (let index = 0; index < orders.length; index += 1) {
    const order = orders[index]!;
    if (
      !isStandingOrderActive(order, now, unobservedIntervals) &&
      protectedIds?.has(order.id) !== true
    ) {
      expired.push({
        order,
        index,
        recency: expiredOrderRecency(order),
      });
    }
  }
  expired.sort((a, b) => b.recency - a.recency || b.index - a.index);
  return expired.map((entry) => entry.order);
}

function pruneExpiredOrders(
  orders: readonly StandingOrder[],
  now: number,
  maxRetainedExpired: number,
  protectedIds?: ReadonlySet<string>,
  unobservedIntervals?: readonly OfflineTimeInterval[],
): StandingOrder[] {
  const expired = rankExpiredOrders(orders, now, protectedIds, unobservedIntervals);
  if (expired.length <= maxRetainedExpired) {
    return [...orders];
  }
  const retainedExpiredIds = new Set(
    expired.slice(0, maxRetainedExpired).map((entry) => entry.id),
  );
  return orders.filter(
    (order) =>
      isStandingOrderActive(order, now, unobservedIntervals) ||
      protectedIds?.has(order.id) === true ||
      retainedExpiredIds.has(order.id),
  );
}

function summarizeStandingOrder(
  order: StandingOrder,
  active: boolean,
  remainingOnlineSeconds: number,
): Record<string, unknown> {
  return {
    id: order.id,
    status: active ? "active" : "expired",
    eventType: order.eventType,
    skillLabel: standingOrderSkillLabel(order),
    ...(order.summarySkills === undefined ? {} : { summarySkills: order.summarySkills }),
    conditions: order.conditions,
    ...(order.interruptActive === undefined ? {} : { interruptActive: order.interruptActive }),
    ...(order.note === undefined ? {} : { note: order.note }),
    createdAt: order.createdAt,
    expiresAt: order.expiresAt,
    remainingOnlineSeconds,
    maxTriggers: order.maxTriggers,
    remainingTriggers: Math.max(0, order.maxTriggers - order.triggerCount),
    cooldownSeconds: order.cooldownSeconds,
    triggerCount: order.triggerCount,
    preemptedCount: order.preemptedCount ?? 0,
    ...(order.lastPreemptedAt === undefined ? {} : { lastPreemptedAt: order.lastPreemptedAt }),
    ...(order.rejectedCount === undefined ? {} : { rejectedCount: order.rejectedCount }),
    ...(order.lastTriggeredAt === undefined ? {} : { lastTriggeredAt: order.lastTriggeredAt }),
    ...(order.expiryNotifiedAt === undefined ? {} : { expiryNotifiedAt: order.expiryNotifiedAt }),
    format: order.program !== undefined ? "ir" : "legacy",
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
  const clock = options.clock ?? Date.now;
  const maxActiveOrders = options.maxActiveOrders ?? MAX_ACTIVE_STANDING_ORDERS;
  const maxRetainedExpiredOrders =
    options.maxRetainedExpiredOrders ?? MAX_RETAINED_EXPIRED_STANDING_ORDERS;
  if (
    !Number.isSafeInteger(maxRetainedExpiredOrders) ||
    maxRetainedExpiredOrders < 0
  ) {
    throw new ReflexError(
      "invalid_input",
      "maxRetainedExpiredOrders must be a non-negative integer",
    );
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
    orders: readonly StandingOrder[],
  ): Promise<void> => {
    await writeJsonAtomic(pathFor(sessionKey), orders);
    cache.delete(sessionKey);
  };

  const changeOrder = (
    rawSessionKey: string,
    orderId: string,
    change: (order: StandingOrder) => StandingOrder | null,
  ) =>
    queue.serialize(async () => {
      const sessionKey = key(rawSessionKey);
      const orders = await read(sessionKey);
      const index = orders.findIndex((order) => order.id === orderId);
      if (index < 0) return null;
      const updated = change(orders[index]!);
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
    create(rawSessionKey, order, origin, unobservedIntervals) {
      if (origin !== "agent_tool") {
        return Promise.reject(
          new ReflexError(
            "non_agent_source",
            "standing orders can only be created by the Agent tool",
          ),
        );
      }
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        if (orders.some((entry) => entry.id === order.id)) {
          invalid(`standing order ${order.id} already exists`);
        }
        const created = parseOrder(order);
        const unobserved =
          unobservedIntervals ?? options.readUnobservedIntervals?.(sessionKey);
        await write(
          sessionKey,
          pruneExpiredOrders(
            [...orders, created],
            clock(),
            maxRetainedExpiredOrders,
            new Set([created.id]),
            unobserved,
          ),
        );
        return created;
      });
    },
    replaceOrders(rawSessionKey, input, origin, unobservedIntervals) {
      if (origin !== "agent_tool") {
        return Promise.reject(
          new ReflexError(
            "non_agent_source",
            "standing orders can only be created by the Agent tool",
          ),
        );
      }
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const existing = await read(sessionKey);
        const removeSet = new Set(input.removeIds);
        const removedIds = existing
          .filter((entry) => removeSet.has(entry.id))
          .map((entry) => entry.id);
        const kept = existing.filter((entry) => !removeSet.has(entry.id));
        const parsedCreated = input.createOrders.map(parseOrder);
        const seenIds = new Set(kept.map((entry) => entry.id));
        for (const created of parsedCreated) {
          if (seenIds.has(created.id)) {
            invalid(`standing order ${created.id} already exists`);
          }
          seenIds.add(created.id);
        }
        const now = clock();
        const unobserved =
          unobservedIntervals ?? options.readUnobservedIntervals?.(sessionKey);
        const combined = [...kept, ...parsedCreated];
        const activeCount = combined.filter((entry) =>
          isStandingOrderActive(entry, now, unobserved),
        ).length;
        if (activeCount > maxActiveOrders) {
          throw new ReflexError(
            "limit",
            `active standing orders (${activeCount}) would exceed maximum (${maxActiveOrders}); replace or clear older orders first`,
          );
        }
        await write(
          sessionKey,
          pruneExpiredOrders(
            combined,
            now,
            maxRetainedExpiredOrders,
            new Set(parsedCreated.map((entry) => entry.id)),
            unobserved,
          ),
        );
        return { removedIds, createdOrders: parsedCreated };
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
            `standing order ${order.id} does not exist`,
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
      return changeOrder(sessionKey, orderId, (order) =>
        outcome === "accepted"
          ? {
              ...order,
              triggerCount: order.triggerCount + 1,
              lastTriggeredAt: at,
              ...(preempted
                ? {
                    preemptedCount: (order.preemptedCount ?? 0) + 1,
                    lastPreemptedAt: at,
                  }
                : {}),
            }
          : { ...order, rejectedCount: (order.rejectedCount ?? 0) + 1 },
      );
    },
    markExpired(rawSessionKey, orderId, at, unobservedIntervals) {
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        const index = orders.findIndex((order) => order.id === orderId);
        if (index < 0) return null;
        const current = orders[index]!;
        const unobserved =
          unobservedIntervals ?? options.readUnobservedIntervals?.(sessionKey);
        if (
          current.expiryNotifiedAt !== undefined ||
          isStandingOrderActive(current, at, unobserved)
        ) {
          return null;
        }
        const updated: StandingOrder = { ...current, expiryNotifiedAt: at };
        orders[index] = updated;
        await write(
          sessionKey,
          pruneExpiredOrders(
            orders,
            at,
            maxRetainedExpiredOrders,
            undefined,
            unobserved,
          ),
        );
        return updated;
      });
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
    removeMany(rawSessionKey, orderIds) {
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        const uniqueIds = [...new Set(orderIds)];
        const existingIds = new Set(orders.map((entry) => entry.id));
        const removedIds = uniqueIds.filter((id) => existingIds.has(id));
        const missingIds = uniqueIds.filter((id) => !existingIds.has(id));
        if (removedIds.length > 0) {
          const removeSet = new Set(removedIds);
          await write(
            sessionKey,
            orders.filter((entry) => !removeSet.has(entry.id)),
          );
        }
        return { removedIds, missingIds };
      });
    },
    clearActive(rawSessionKey, at, unobservedIntervals) {
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        const now = at ?? clock();
        const unobserved =
          unobservedIntervals ?? options.readUnobservedIntervals?.(sessionKey);
        const removedIds = orders
          .filter((entry) => isStandingOrderActive(entry, now, unobserved))
          .map((entry) => entry.id);
        if (removedIds.length > 0) {
          const removeSet = new Set(removedIds);
          await write(
            sessionKey,
            orders.filter((entry) => !removeSet.has(entry.id)),
          );
        }
        return removedIds;
      });
    },
  };
}

export interface ReflexToolOptions {
  readonly store: ReflexStore;
  readonly sessionKey: string;
  readonly clock?: () => number;
  /** Offline and paused intervals excluded from standing-order TTL calculations. */
  readonly readUnobservedIntervals?: () => readonly OfflineTimeInterval[] | undefined;
}

/** Creates the Agent-facing standing-order inspection and removal tools (`reflex__clear`, `reflex__list`). */
export function createReflexTools(
  options: ReflexToolOptions,
): readonly RegisteredTool[] {
  const clock = options.clock ?? Date.now;
  const base = {
    category: "cognition" as const,
    executionMode: "immediate" as const,
    sideEffect: "session" as const,
    availability: "available" as const,
    version: "1.0.0",
    permissions: [],
    timeoutMs: 5_000,
  };

  const clear: RegisteredTool = {
    ...base,
    name: REFLEX_TOOL_NAMES.clear,
    description:
      "Remove standing responses by single orderId, batch orderIds, or all: true (clears all currently active standing responses).",
    parameters: {
      type: "object",
      properties: {
        orderId: {
          type: "string",
          description: "Remove a single standing order by ID.",
        },
        orderIds: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Remove multiple standing orders by ID in one atomic call.",
        },
        all: {
          type: "boolean",
          description: "Set true to clear all currently active standing orders.",
        },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const hasOrderId = args.orderId !== undefined;
      const hasOrderIds = args.orderIds !== undefined;
      const hasAll = args.all !== undefined;
      if (hasAll && typeof args.all !== "boolean") {
        return {
          status: "failed",
          content: "all must be a boolean",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      if (
        hasOrderId &&
        (typeof args.orderId !== "string" || args.orderId.trim().length === 0)
      ) {
        return {
          status: "failed",
          content: "orderId must be a non-empty string",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      if (
        hasOrderIds &&
        (!Array.isArray(args.orderIds) ||
          args.orderIds.length === 0 ||
          args.orderIds.some(
            (id) => typeof id !== "string" || id.trim().length === 0,
          ))
      ) {
        return {
          status: "failed",
          content: "orderIds must be a non-empty array of non-empty strings",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      const clearAll = args.all === true;
      const selectorCount =
        Number(hasOrderId) + Number(hasOrderIds) + Number(clearAll);
      if (selectorCount !== 1) {
        return {
          status: "failed",
          content: "specify exactly one of orderId, orderIds, or all: true",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      if (hasOrderId) {
        const orderId = args.orderId as string;
        const removed = await options.store.remove(options.sessionKey, orderId);
        return removed
          ? {
              status: "completed",
              content: JSON.stringify({
                removed: true,
                removedCount: 1,
                removedIds: [orderId],
              }),
            }
          : {
              status: "failed",
              content: `standing order ${orderId} does not exist`,
              metadata: { errorCode: "not_found" },
            };
      }
      if (hasOrderIds) {
        const result = await options.store.removeMany(
          options.sessionKey,
          args.orderIds as readonly string[],
        );
        if (result.removedIds.length === 0) {
          return {
            status: "failed",
            content: `none of the requested standing orders exist: ${result.missingIds.join(", ")}`,
            metadata: { errorCode: "not_found" },
          };
        }
        return {
          status: "completed",
          content: JSON.stringify({
            removed: true,
            removedCount: result.removedIds.length,
            removedIds: result.removedIds,
            ...(result.missingIds.length === 0
              ? {}
              : { missingIds: result.missingIds }),
          }),
        };
      }
      const removedIds = await options.store.clearActive(
        options.sessionKey,
        clock(),
        options.readUnobservedIntervals?.(),
      );
      return {
        status: "completed",
        content: JSON.stringify({
          removed: removedIds.length > 0,
          removedCount: removedIds.length,
          removedIds,
        }),
      };
    },
  };

  const list: RegisteredTool = {
    ...base,
    name: REFLEX_TOOL_NAMES.list,
    description:
      "List compact summaries of active standing responses (omitting IR AST by default). Pass includeExpired: true to include expired summaries after active ones, or orderId to inspect one order's full compiled IR or legacy inputs.",
    parameters: {
      type: "object",
      properties: {
        includeExpired: {
          type: "boolean",
          description:
            "Include expired or exhausted orders as compact summaries after active orders (default false).",
        },
        orderId: {
          type: "string",
          description:
            "Inspect one standing order by ID in full detail, including its compiled IR program or legacy inputs.",
        },
      },
      additionalProperties: false,
    },
    async handler(args) {
      if (
        args.includeExpired !== undefined &&
        typeof args.includeExpired !== "boolean"
      ) {
        return {
          status: "failed",
          content: "includeExpired must be a boolean",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      if (
        args.orderId !== undefined &&
        (typeof args.orderId !== "string" || args.orderId.trim().length === 0)
      ) {
        return {
          status: "failed",
          content: "orderId must be a non-empty string",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      const now = clock();
      const unobserved = options.readUnobservedIntervals?.();
      const orders = await options.store.list(options.sessionKey);
      if (typeof args.orderId === "string") {
        const found = orders.find((entry) => entry.id === args.orderId);
        if (found === undefined) {
          return {
            status: "failed",
            content: `standing order ${args.orderId} does not exist`,
            metadata: { errorCode: "not_found" },
          };
        }
        return {
          status: "completed",
          content: JSON.stringify({
            order: {
              ...found,
              status: isStandingOrderActive(found, now, unobserved)
                ? "active"
                : "expired",
              remainingOnlineSeconds: Math.ceil(
                standingOrderRemainingMs(found, now, unobserved) / 1_000,
              ),
              skillLabel: standingOrderSkillLabel(found),
              remainingTriggers: Math.max(0, found.maxTriggers - found.triggerCount),
              preemptedCount: found.preemptedCount ?? 0,
            },
          }),
        };
      }
      const includeExpired = args.includeExpired === true;
      const activeOrders = orders.filter((entry) =>
        isStandingOrderActive(entry, now, unobserved),
      );
      const expiredOrders = rankExpiredOrders(orders, now, undefined, unobserved);
      return {
        status: "completed",
        content: JSON.stringify({
          activeCount: activeOrders.length,
          expiredCount: expiredOrders.length,
          orders: [
            ...activeOrders.map((entry) =>
              summarizeStandingOrder(
                entry,
                true,
                Math.ceil(standingOrderRemainingMs(entry, now, unobserved) / 1_000),
              ),
            ),
            ...(includeExpired
              ? expiredOrders.map((entry) =>
                  summarizeStandingOrder(
                    entry,
                    false,
                    Math.ceil(
                      standingOrderRemainingMs(entry, now, unobserved) / 1_000,
                    ),
                  ),
                )
              : []),
          ],
        }),
      };
    },
  };
  return [clear, list];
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
  readonly outcome: "started" | "not_started" | "expired" | "unhandled_urgent";
  readonly preempted?: true;
  readonly preemptedCount?: number;
}

const DEFAULT_UNHANDLED_EVENT_NOTICE_COOLDOWN_MS = 10 * 60_000;

export interface ReflexEngineOptions {
  readonly sessionKey: string;
  readonly store: ReflexStore;
  readonly execute: (
    order: StandingOrder,
    triggerIndex: number,
    resolvedInputs: Readonly<Record<string, unknown>>,
    signal: GameSignal,
  ) => Promise<ReflexExecutionResult>;
  /** Factual notice for the Agent (the Driver decides when to think). */
  readonly onNotice: (notice: StandingOrderTriggerNotice) => void;
  readonly clock?: () => number;
  /** Offline and paused intervals excluded from standing-order TTL calculations. */
  readonly readUnobservedIntervals?: () => readonly OfflineTimeInterval[] | undefined;
  /** True while a standing-order execution is still running. */
  readonly isExecutionInFlight?: () => boolean;
  /**
   * Adapter-declared event types eligible for standing reflexes. When a high or
   * critical signal of one of these types arrives with no active standing order
   * mounted for that event type, the engine emits a rate-limited factual
   * coverage notice (never executes actions or mounts reflexes automatically).
   */
  readonly observableEventTypes?: ReadonlySet<string>;
  /** Minimum per-eventType interval between unhandled-urgent coverage notices. */
  readonly unhandledEventNoticeCooldownMs?: number;
}

export interface ReflexEngine {
  handleSignal(signal: GameSignal): Promise<void>;
}

export function createReflexEngine(
  options: ReflexEngineOptions,
): ReflexEngine {
  const clock = options.clock ?? Date.now;
  const inFlight = new Set<string>();
  const seen = new Set<string>();
  const lastUnhandledNoticeAt = new Map<string, number>();
  const unhandledCooldownMs =
    typeof options.unhandledEventNoticeCooldownMs === "number" &&
    Number.isFinite(options.unhandledEventNoticeCooldownMs) &&
    options.unhandledEventNoticeCooldownMs >= 0
      ? options.unhandledEventNoticeCooldownMs
      : DEFAULT_UNHANDLED_EVENT_NOTICE_COOLDOWN_MS;
  let executing = 0;
  const notifyExpiry = async (
    order: StandingOrder,
    at: number,
  ): Promise<boolean> => {
    const unobserved = options.readUnobservedIntervals?.();
    if (
      order.expiryNotifiedAt !== undefined ||
      isStandingOrderActive(order, at, unobserved)
    ) {
      return false;
    }
    const expired = await options.store.markExpired(
      options.sessionKey,
      order.id,
      at,
      unobserved,
    );
    if (expired === null) return false;
    options.onNotice({
      id: `reflex:${order.id}:expired`,
      kind: "event",
      source: "reflex_result",
      outcome: "expired",
      summary: JSON.stringify({
        fact: "ludens.reflex.expired",
        orderId: order.id,
        reason:
          expired.triggerCount >= expired.maxTriggers ? "maxTriggers" : "expiresAt",
        eventType: expired.eventType,
        triggerCount: expired.triggerCount,
        ...(expired.note === undefined ? {} : { note: expired.note }),
        renewalHint:
          "Use reflex__design if you want to renew (reusable by orderId) or adjust this standing reflex.",
      }),
      createdAt: at,
    });
    return true;
  };
  return {
    async handleSignal(signal) {
      if (seen.has(signal.id)) return;
      // An in-flight standing order suppresses dispatch but still permits expiry notices.
      const suppressDispatch =
        executing > 0 || options.isExecutionInFlight?.() === true;
      seen.add(signal.id);
      if (seen.size > 512) {
        seen.delete(seen.values().next().value as string);
      }
      const now = clock();
      const unobserved = options.readUnobservedIntervals?.();
      const orders = await options.store.list(options.sessionKey);
      let hasActiveOrderForEventType = false;
      let notifiedExpiryForSignalType = false;
      for (const order of orders) {
        if (!isStandingOrderActive(order, now, unobserved)) {
          const notified = await notifyExpiry(order, now);
          if (notified && order.eventType === signal.type) {
            notifiedExpiryForSignalType = true;
          }
          continue;
        }
        if (order.eventType === signal.type) {
          hasActiveOrderForEventType = true;
        }
        if (
          suppressDispatch ||
          inFlight.has(order.id) ||
          !matchesOrder(order, signal, now, unobserved)
        ) {
          continue;
        }
        inFlight.add(order.id);
        try {
          const triggerIndex = order.triggerCount + (order.rejectedCount ?? 0) + 1;
          const bound: ResolvedOrderInputsResult =
            order.program !== undefined
              ? { ok: true, inputs: signalToIrInputs(signal) }
              : resolveOrderInputs(order.inputs ?? {}, signal);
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
              result = await options.execute(
                order,
                triggerIndex,
                bound.inputs,
                signal,
              );
            } catch (error) {
              result = {
                kind: "rejected",
                code: "execution_error",
                reason: error instanceof Error ? error.message : String(error),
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
              ...(result.executionId === undefined
                ? {}
                : { executionId: result.executionId }),
            };
          }
          const at = clock();
          const preempted = result.kind === "accepted" && result.preempted === true;
          const updated = await options.store.recordTrigger(
            options.sessionKey,
            order.id,
            at,
            result.kind,
            preempted,
          );
          const preemption = preempted
            ? {
                preempted: true as const,
                preemptedCount:
                  updated?.preemptedCount ?? (order.preemptedCount ?? 0) + 1,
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
                    rejectedCount:
                      updated?.rejectedCount ?? (order.rejectedCount ?? 0) + 1,
                    executionId: result.executionId ?? null,
                    code: result.code,
                    reason: result.reason,
                  },
            ),
            createdAt: at,
            outcome: result.kind === "accepted" ? "started" : "not_started",
          });
          if (updated !== null) await notifyExpiry(updated, at);
        } finally {
          inFlight.delete(order.id);
        }
      }
      if (
        !hasActiveOrderForEventType &&
        !notifiedExpiryForSignalType &&
        options.observableEventTypes !== undefined &&
        options.observableEventTypes.has(signal.type) &&
        (signal.urgency === "high" || signal.urgency === "critical")
      ) {
        const lastNotifiedAt = lastUnhandledNoticeAt.get(signal.type);
        if (lastNotifiedAt === undefined || now - lastNotifiedAt >= unhandledCooldownMs) {
          lastUnhandledNoticeAt.set(signal.type, now);
          options.onNotice({
            id: `reflex:coverage:${signal.type}:${now}`,
            kind: "event",
            source: "reflex_result",
            outcome: "unhandled_urgent",
            summary: JSON.stringify({
              fact: "ludens.reflex.unhandled_urgent_event",
              eventType: signal.type,
              urgency: signal.urgency,
              activeOrdersForEventType: 0,
              note: `No active standing reflex is mounted for ${signal.type}; reasoning turns take seconds whereas reflex__design can mount an immediate event-triggered reaction in the background if you want one.`,
            }),
            createdAt: now,
          });
        }
      }
    },
  };
}

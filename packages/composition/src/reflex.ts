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
import { join } from "node:path";

import type { SkillRef } from "@ludens/capabilities/contracts";
import type { GameSignal } from "@ludens/core/events";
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
] as const;
export const REFLEX_OPERATORS = ["eq", "ne", "lt", "gt", "in", "exists"] as const;

export type ReflexField = (typeof REFLEX_FIELDS)[number];
export type ReflexOperator = (typeof REFLEX_OPERATORS)[number];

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
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly maxTriggers: number;
  readonly cooldownSeconds: number;
  readonly triggerCount: number;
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

function assertCondition(value: unknown, index: number): ReflexCondition {
  if (!isRecord(value)) {
    invalid(`conditions[${index}] must be an object`);
  }
  if (
    typeof value.field !== "string" ||
    !(REFLEX_FIELDS as readonly string[]).includes(value.field)
  ) {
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
    return { field: value.field as ReflexField, op, value: value.value };
  }
  if (op === "in") {
    if (
      !Array.isArray(value.value) ||
      !value.value.every((entry): entry is string => typeof entry === "string")
    ) {
      invalid(`conditions[${index}].value must be a string array for in`);
    }
    return { field: value.field as ReflexField, op, value: value.value };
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
  return { field: value.field as ReflexField, op, value: value.value };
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
  return signal[field];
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
  /** Atomically increments triggerCount and returns the updated order. */
  recordTrigger(
    sessionKey: string,
    orderId: string,
    at: number
  ): Promise<StandingOrder | null>;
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
  const inputs = value.inputs;
  if (!isRecord(inputs)) {
    throw new ReflexError("corrupt", "standing order inputs are invalid");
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
  const triggerCount = numeric("triggerCount");
  if (!Number.isSafeInteger(triggerCount) || triggerCount < 0) {
    throw new ReflexError("corrupt", "standing order triggerCount is invalid");
  }
  const lastTriggeredAt =
    value.lastTriggeredAt === undefined
      ? undefined
      : numeric("lastTriggeredAt");
  return {
    id,
    eventType,
    conditions,
    skill: skill as unknown as SkillRef,
    inputs,
    createdAt: numeric("createdAt"),
    expiresAt: numeric("expiresAt"),
    maxTriggers: numeric("maxTriggers"),
    cooldownSeconds: numeric("cooldownSeconds"),
    triggerCount,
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
  const pathFor = (sessionKey: string): string =>
    join(options.dataDir, "sessions", sessionKey, "reflex.json");
  const key = (value: string): string => assertSafePathSegment(value, "sessionKey");

  const read = async (sessionKey: string): Promise<StandingOrder[]> => {
    let raw: unknown;
    try {
      raw = await readJsonFile(pathFor(sessionKey));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new ReflexError("corrupt", `reflex ${sessionKey} is not JSON`);
      }
      throw error;
    }
    if (raw === undefined || raw === null) {
      return [];
    }
    if (!Array.isArray(raw)) {
      throw new ReflexError("corrupt", `reflex ${sessionKey} is not an array`);
    }
    return raw.map(parseOrder);
  };

  const write = async (
    sessionKey: string,
    orders: readonly StandingOrder[]
  ): Promise<void> => {
    await writeJsonAtomic(pathFor(sessionKey), orders);
  };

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
    recordTrigger(rawSessionKey, orderId, at) {
      return queue.serialize(async () => {
        const sessionKey = key(rawSessionKey);
        const orders = await read(sessionKey);
        const index = orders.findIndex((entry) => entry.id === orderId);
        if (index < 0) {
          return null;
        }
        const updated: StandingOrder = {
          ...orders[index],
          triggerCount: orders[index].triggerCount + 1,
          lastTriggeredAt: at,
        };
        const next = [...orders];
        next[index] = updated;
        await write(sessionKey, next);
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
  };
}

export interface ReflexToolOptions {
  readonly store: ReflexStore;
  readonly sessionKey: string;
  readonly clock?: () => number;
  readonly generateId?: () => string;
  /** Default cooldown when the Agent does not set one. */
  readonly defaultCooldownSeconds?: number;
}

function skillRefOf(value: unknown): SkillRef {
  if (!isRecord(value)) {
    return invalid("skill must be an object");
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
      "Register one standing response: when a matching game event arrives, the system executes exactly this Skill with these inputs. It is your own authorization; it expires and has a trigger limit. It never selects a new goal.",
    parameters: {
      type: "object",
      properties: {
        eventType: { type: "string" },
        conditions: {
          type: "array",
          items: { type: "object" },
        },
        skill: { type: "object" },
        inputs: { type: "object" },
        expiresInSeconds: { type: "integer", minimum: 1, maximum: 86_400 },
        maxTriggers: { type: "integer", minimum: 1, maximum: 100 },
        cooldownSeconds: { type: "integer", minimum: 0, maximum: 3_600 },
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
        const skill = skillRefOf(args.skill);
        if (!isRecord(args.inputs)) {
          invalid("inputs must be an object");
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
        const now = clock();
        const order: StandingOrder = {
          id: generateId(),
          eventType: args.eventType,
          conditions,
          skill,
          inputs: args.inputs as Readonly<Record<string, unknown>>,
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
    description: "List your standing responses and their trigger counts.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler() {
      const orders = await options.store.list(options.sessionKey);
      return {
        status: "completed",
        content: JSON.stringify({ orders }),
      };
    },
  };
  return [set, clear, list];
}

export type ReflexExecutionResult =
  | {
      readonly kind: "accepted";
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

export interface ReflexEngineOptions {
  readonly sessionKey: string;
  readonly store: ReflexStore;
  readonly execute: (
    order: StandingOrder,
    triggerIndex: number
  ) => Promise<ReflexExecutionResult>;
  /** Factual notice for the Agent (the Driver decides when to think). */
  readonly onNotice: (notice: {
    readonly id: string;
    readonly kind: "event";
    readonly source: "reflex_result";
    readonly summary: string;
    readonly createdAt: number;
    /** Typed control fact; never inferred from `summary`. */
    readonly outcome: "started" | "not_started";
  }) => void;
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
  return {
    async handleSignal(signal) {
      // Events produced by a standing order's own execution must not trigger
      // another order (no cascade).
      if (
        executing > 0 ||
        options.isExecutionInFlight?.() === true ||
        seen.has(signal.id)
      ) {
        return;
      }
      seen.add(signal.id);
      if (seen.size > 512) {
        seen.delete(seen.values().next().value as string);
      }
      const now = clock();
      const orders = await options.store.list(options.sessionKey);
      for (const order of orders) {
        if (inFlight.has(order.id) || !matchesOrder(order, signal, now)) {
          continue;
        }
        inFlight.add(order.id);
        try {
          const triggerIndex = order.triggerCount + 1;
          executing += 1;
          let result: ReflexExecutionResult;
          try {
            result = await options.execute(order, triggerIndex);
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
          const updated = await options.store.recordTrigger(
            options.sessionKey,
            order.id,
            clock()
          );
          options.onNotice({
            id: `reflex:${order.id}:${triggerIndex}`,
            kind: "event",
            source: "reflex_result",
            summary: JSON.stringify(
              result.kind === "accepted"
                ? {
                    fact: "standing_order_started",
                    actor: "agent_standing_order",
                    orderId: order.id,
                    triggerCount: updated?.triggerCount ?? triggerIndex,
                    executionId: result.executionId ?? null,
                    status: result.status ?? null,
                    summary: result.summary ?? null,
                  }
                : {
                    fact: "standing_order_not_started",
                    actor: "agent_standing_order",
                    orderId: order.id,
                    triggerCount: updated?.triggerCount ?? triggerIndex,
                    executionId: result.executionId ?? null,
                    code: result.code,
                    reason: result.reason,
                  }
            ),
            createdAt: clock(),
            outcome:
              result.kind === "accepted" ? "started" : "not_started",
          });
        } finally {
          inFlight.delete(order.id);
        }
      }
    },
  };
}

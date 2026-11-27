/**
 * Agent-owned wakeup schedules (F3-T3).
 *
 * One appointment per Session, persisted under
 * `sessions/<sessionKey>/wakeup.json`. The tool records the Agent's own next
 * thinking opportunity; the Driver reads it and starts a `scheduled` Run when
 * it is due. Scheduling never acts in the game and never creates a Run by
 * itself.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ReasoningMode } from "@ludens/core/session";
import type { RegisteredTool } from "@ludens/core/tools";

import { createSerialQueue } from "@ludens/composition/packages/serialize";
import { assertSafePathSegment } from "@ludens/composition/path-segments";
import { readJsonFile, writeJsonAtomic } from "@ludens/composition/json-store";

export const SCHEDULE_WAKEUP_TOOL_NAME = "session__schedule_wakeup";
export const MAX_SCHEDULE_WAKEUP_SECONDS = 120;

export interface ScheduledWakeup {
  readonly id: string;
  readonly at: number;
  readonly scheduledAt: number;
  readonly mode?: ReasoningMode;
  readonly note?: string;
}

export class WakeupStoreError extends Error {
  readonly code: "invalid_input" | "corrupt";

  constructor(code: WakeupStoreError["code"], message: string) {
    super(message);
    this.name = "WakeupStoreError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWakeup(value: unknown): ScheduledWakeup {
  if (!isRecord(value)) {
    throw new WakeupStoreError("corrupt", "wakeup record is not an object");
  }
  const id = value.id;
  const at = value.at;
  const scheduledAt = value.scheduledAt;
  if (typeof id !== "string" || id.length === 0) {
    throw new WakeupStoreError("corrupt", "wakeup id is invalid");
  }
  if (typeof at !== "number" || !Number.isFinite(at)) {
    throw new WakeupStoreError("corrupt", "wakeup at is invalid");
  }
  if (typeof scheduledAt !== "number" || !Number.isFinite(scheduledAt)) {
    throw new WakeupStoreError("corrupt", "wakeup scheduledAt is invalid");
  }
  const mode = value.mode;
  if (mode !== undefined && mode !== "fast" && mode !== "deliberate") {
    throw new WakeupStoreError("corrupt", "wakeup mode is invalid");
  }
  const note = value.note;
  if (note !== undefined && typeof note !== "string") {
    throw new WakeupStoreError("corrupt", "wakeup note is invalid");
  }
  return {
    id,
    at,
    scheduledAt,
    ...(mode === undefined ? {} : { mode }),
    ...(note === undefined ? {} : { note }),
  };
}

export interface WakeupStoreOptions {
  readonly dataDir: string;
}

export interface WakeupStore {
  read(sessionKey: string): Promise<ScheduledWakeup | null>;
  /** Replaces the single pending appointment and reports the old one. */
  schedule(
    sessionKey: string,
    wakeup: ScheduledWakeup
  ): Promise<ScheduledWakeup | null>;
  clear(sessionKey: string): Promise<void>;
  /** In-process notification used by the Driver to re-arm its timer. */
  subscribe(listener: (sessionKey: string) => void): () => void;
}

export function createWakeupStore(
  options: WakeupStoreOptions
): WakeupStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw new WakeupStoreError(
      "invalid_input",
      "wakeup store requires a non-empty dataDir"
    );
  }
  const queue = createSerialQueue();
  const listeners = new Set<(sessionKey: string) => void>();
  const pathFor = (sessionKey: string): string =>
    join(options.dataDir, "sessions", sessionKey, "wakeup.json");
  const assertKey = (value: string): string =>
    assertSafePathSegment(value, "sessionKey");

  const notify = (sessionKey: string): void => {
    for (const listener of listeners) {
      listener(sessionKey);
    }
  };

  const read = async (
    sessionKey: string
  ): Promise<ScheduledWakeup | null> => {
    let raw: unknown;
    try {
      raw = await readJsonFile(pathFor(sessionKey));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new WakeupStoreError(
          "corrupt",
          `wakeup ${sessionKey} is not valid JSON`
        );
      }
      throw error;
    }
    return raw === undefined || raw === null ? null : parseWakeup(raw);
  };

  return {
    read(rawSessionKey) {
      return read(assertKey(rawSessionKey));
    },
    schedule(rawSessionKey, wakeup) {
      return queue.serialize(async () => {
        const sessionKey = assertKey(rawSessionKey);
        const existing = await read(sessionKey);
        await writeJsonAtomic(pathFor(sessionKey), parseWakeup(wakeup));
        notify(sessionKey);
        return existing;
      });
    },
    clear(rawSessionKey) {
      return queue.serialize(async () => {
        const sessionKey = assertKey(rawSessionKey);
        await writeJsonAtomic(pathFor(sessionKey), null);
        notify(sessionKey);
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface ScheduleWakeupToolOptions {
  readonly store: WakeupStore;
  readonly sessionKey: string;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
  /** Optional check preventing 0-second wakeup spins while an execution is already active. */
  readonly hasActiveExecution?: () => Promise<boolean>;
  /** Maximum single-wakeup delay in seconds; defaults to MAX_SCHEDULE_WAKEUP_SECONDS (120). */
  readonly maxAfterSeconds?: number;
}

/**
 * Agent-facing tool. It records the Agent's own next thinking opportunity; it
 * does not act in the game, create a Run, or choose a goal.
 */
export function createScheduleWakeupTool(
  options: ScheduleWakeupToolOptions
): RegisteredTool {
  const clock = options.clock ?? Date.now;
  const generateId = options.generateId ?? (() => randomUUID());
  const maxAfterSeconds =
    options.maxAfterSeconds ?? MAX_SCHEDULE_WAKEUP_SECONDS;
  let lastTurnState: {
    readonly turnId: string;
    readonly afterSeconds: number;
    readonly mode: ReasoningMode | undefined;
    readonly note: string | undefined;
    readonly updates: number;
  } | null = null;
  return {
    name: SCHEDULE_WAKEUP_TOOL_NAME,
    description:
      "Schedule your own next thinking opportunity. Records a wakeup for this Session; it does not act in the game, create a Run, or change your goal. While waiting for a scheduled wakeup, the character stays idle until the wakeup time or an external game event arrives (background world timers continue advancing even if you do other nearby work instead of sleeping). afterSeconds=0 means continue as soon as possible. A later wakeup replaces the previous one. After calling this, end your turn with plain text (no further tool calls) to wait; do not call it merely to wait for a running execution, which notifies you automatically.",
    parameters: {
      type: "object",
      properties: {
        afterSeconds: { type: "integer", minimum: 0, maximum: maxAfterSeconds },
        mode: { type: "string", enum: ["fast", "deliberate"] },
        note: {
          type: "string",
          description:
            "Your own reminder. It is shown back to you verbatim at wakeup.",
        },
      },
      required: ["afterSeconds"],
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
      const turnId =
        typeof context?.turnId === "string" && context.turnId.length > 0
          ? context.turnId
          : null;
      const afterSeconds = args.afterSeconds;
      if (
        typeof afterSeconds !== "number" ||
        !Number.isSafeInteger(afterSeconds) ||
        afterSeconds < 0 ||
        afterSeconds > maxAfterSeconds
      ) {
        return {
          status: "failed",
          content: `afterSeconds must be an integer between 0 and ${maxAfterSeconds}.`,
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      const mode = args.mode;
      if (mode !== undefined && mode !== "fast" && mode !== "deliberate") {
        return {
          status: "failed",
          content: "mode must be fast or deliberate.",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      const note = args.note;
      if (
        note !== undefined &&
        (typeof note !== "string" || note.length > 2_000)
      ) {
        return {
          status: "failed",
          content: "note must be a string of at most 2000 characters.",
          metadata: { errorCode: "invalid_arguments" },
        };
      }
      const sameTurn =
        turnId !== null && lastTurnState !== null && lastTurnState.turnId === turnId
          ? lastTurnState
          : null;
      const unchangedInTurn =
        sameTurn !== null &&
        sameTurn.afterSeconds === afterSeconds &&
        sameTurn.mode === mode &&
        sameTurn.note === note;
      if (sameTurn !== null && (unchangedInTurn || sameTurn.updates >= 1)) {
        return {
          status: "failed",
          content:
            "A wakeup was already scheduled in this turn. End your turn now with plain text (no further tool calls).",
          metadata: { errorCode: "duplicate_wakeup_in_turn" },
        };
      }
      const activeExecution =
        options.hasActiveExecution !== undefined &&
        (await options.hasActiveExecution());
      if (afterSeconds === 0 && activeExecution) {
        return {
          status: "failed",
          content:
            "An execution is already running and will notify you automatically upon completion. End your turn with plain text instead of scheduling a 0-second wakeup.",
          metadata: { errorCode: "execution_in_progress" },
        };
      }
      const now = clock();
      const wakeup: ScheduledWakeup = {
        id: generateId("wakeup"),
        at: now + afterSeconds * 1_000,
        scheduledAt: now,
        ...(mode === undefined ? {} : { mode }),
        ...(note === undefined ? {} : { note }),
      };
      const replaced = await options.store.schedule(
        options.sessionKey,
        wakeup
      );
      if (turnId !== null) {
        lastTurnState = {
          turnId,
          afterSeconds,
          mode,
          note,
          updates: sameTurn === null ? 0 : sameTurn.updates + 1,
        };
      }
      return {
        status: "completed",
        content: JSON.stringify({
          scheduled: wakeup,
          replaced,
          hint: activeExecution
            ? "Wakeup scheduled (active execution also auto-notifies on completion; do not poll skill__status). End your turn now with plain text."
            : "Wakeup scheduled. End your turn now with plain text (no further tool calls) to wait.",
        }),
        metadata: {
          wakeupId: wakeup.id,
          at: wakeup.at,
          ...(replaced === null ? {} : { replacedId: replaced.id }),
        },
      };
    },
  };
}

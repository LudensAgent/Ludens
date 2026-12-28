/**
 * Agent-owned pre-planned continuation queue.
 *
 * Allows the Agent to stage at most one follow-up Skill while an execution is
 * in flight (think-while-acting). The framework validates the Skill and inputs
 * against the contract at stage time, verifies that the environment scope has
 * not changed and that the prior execution completed successfully. A continue
 * sequence can also qualify when every failure predates staging and its final
 * step completed at or after staging.
 *
 * Autonomy boundary: the framework never invents, modifies, or chooses a
 * follow-up Skill. Other failures, cancellation, unknown outcomes and scope
 * changes invalidate the staged item and report the fact back to the Agent.
 */

import { randomUUID } from "node:crypto";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { RegisteredTool } from "@ludensagent/core/tools";

export const SKILL_QUEUE_NEXT_TOOL_NAME = "skill__queue_next";

export interface QueuedContinuation {
  readonly id: string;
  readonly skill: SkillRef;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly note?: string;
  readonly queuedAt: number;
  readonly scopeEpoch?: string;
  readonly sourceRunId?: string;
  readonly sourceTurnId?: string;
}

export interface ContinuationInFlight {
  readonly executionId: string;
  readonly skill: SkillRef;
  readonly startedAt: number;
  readonly note?: string;
}

export interface ContinuationStateSnapshot {
  readonly inFlight: ContinuationInFlight | null;
  readonly queued: QueuedContinuation | null;
}

export interface ContinuationQueue {
  peek(sessionKey: string): QueuedContinuation | null;
  stage(
    sessionKey: string,
    item: QueuedContinuation
  ): QueuedContinuation | null;
  take(sessionKey: string): QueuedContinuation | null;
  clear(sessionKey: string): QueuedContinuation | null;
}

export function createContinuationQueue(): ContinuationQueue {
  const staged = new Map<string, QueuedContinuation>();
  return {
    peek(sessionKey) {
      return staged.get(sessionKey) ?? null;
    },
    stage(sessionKey, item) {
      const previous = staged.get(sessionKey) ?? null;
      staged.set(sessionKey, item);
      return previous;
    },
    take(sessionKey) {
      const current = staged.get(sessionKey) ?? null;
      if (current !== null) {
        staged.delete(sessionKey);
      }
      return current;
    },
    clear(sessionKey) {
      const current = staged.get(sessionKey) ?? null;
      if (current !== null) {
        staged.delete(sessionKey);
      }
      return current;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSkillRef(
  raw: unknown,
  resolveHandle: (handle: string) => SkillRef | undefined
): SkillRef | { readonly error: string } {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return {
        error:
          "skill must be a non-empty discovered Skill name, sk_... handle, or SkillRef",
      };
    }
    const resolved = resolveHandle(trimmed);
    if (resolved === undefined) {
      if (trimmed === "skill__sequence") {
        return {
          error:
            '"skill__sequence" is a tool, not a Skill; skill__queue_next stages at most one single discovered Skill (e.g. domain.action or sk_... handle). To run a multi-step sequence, wait for the active execution to finish and call skill__sequence directly (or stage only the first single Skill now).',
        };
      }
      if (trimmed.includes("__")) {
        return {
          error: `"${trimmed}" looks like a tool name, not a Skill identifier; skill__queue_next stages at most one single discovered Skill from capability__list (or sk_... handle / full SkillRef). Call "${trimmed}" directly instead of passing it to skill__queue_next.`,
        };
      }
      return {
        error: `unknown or ambiguous skill identifier "${trimmed}"; discover a skill via capability__list or pass a full SkillRef`,
      };
    }
    return resolved;
  }
  if (isRecord(raw)) {
    const { namespace, skillId, version, contentHash } = raw;
    if (
      typeof namespace === "string" &&
      namespace.length > 0 &&
      typeof skillId === "string" &&
      skillId.length > 0 &&
      typeof version === "string" &&
      version.length > 0 &&
      typeof contentHash === "string" &&
      contentHash.length > 0
    ) {
      return { namespace, skillId, version, contentHash };
    }
  }
  return {
    error:
      "skill must be a discovered Skill name, sk_... handle, or SkillRef { namespace, skillId, version, contentHash }",
  };
}

export interface QueueNextToolOptions {
  readonly queue: ContinuationQueue;
  readonly sessionKey: string;
  readonly resolveHandle: (handle: string) => SkillRef | undefined;
  readonly validateSkill: (
    skill: SkillRef,
    inputs: Readonly<Record<string, unknown>>
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>;
  readonly currentScopeEpoch: () => Promise<string | undefined> | string | undefined;
  /** Returns true if any execution is currently open/running for this Session. */
  readonly hasActiveExecution: () => Promise<boolean>;
  /**
   * Optional immediate dispatch when the Agent calls `skill__queue_next` after
   * the prior execution already finished, preventing a handoff race.
   */
  readonly dispatchImmediately?: (
    item: QueuedContinuation
  ) => Promise<
    | { readonly ok: true; readonly executionId: string; readonly summary: string }
    | {
        readonly ok: false;
        readonly message: string;
        readonly executionId?: string;
        readonly recorded?: boolean;
      }
  >;
  /**
   * When true, declares an optional top-level `thought` string property in
   * `skill__queue_next`'s JSON schema. Defaults to false for zero token
   * overhead when Action Thought observability is disabled.
   */
  readonly includeThoughtArgument?: boolean;
  /**
   * Optional character limit advertised in the `thought` parameter description
   * when `includeThoughtArgument` is true. Defaults to 50.
   */
  readonly thoughtMaxChars?: number;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
}

export function createQueueNextTool(
  options: QueueNextToolOptions
): RegisteredTool {
  const clock = options.clock ?? Date.now;
  const generateId =
    options.generateId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  let lastImmediateTurnId: string | null = null;
  let immediateDispatchesInTurn = 0;

  return {
    name: SKILL_QUEUE_NEXT_TOOL_NAME,
    description:
      "Stage, read or clear one follow-up Skill. Runs on success. For onError='continue', a failed sequence qualifies only if all failures predate staging and its final step completes at or after staging. Other failures, cancellation, unknown results and scope changes clear it.",
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["set", "read", "clear"],
          description: "Defaults to 'set'.",
        },
        skill: {
          description:
            "One single discovered Skill name (e.g. domain.action), sk_... handle, or exact SkillRef {namespace, skillId, version, contentHash} — not a tool name like skill__sequence. Required for operation 'set'.",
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
              required: ["namespace", "skillId", "version", "contentHash"],
              additionalProperties: false,
            },
          ],
        },
        inputs: {
          type: "object",
          description: "Skill inputs object (defaults to {} when omitted for zero-argument Skills).",
        },
        input: {
          type: "object",
          description: "Optional alias for inputs when inputs is omitted.",
        },
        note: {
          type: "string",
          description: "Optional brief note describing why this step follows.",
        },
        ...(options.includeThoughtArgument === true
          ? {
              thought: {
                description: `Optional brief inner thought or intention before executing this action (concise single sentence, <= ${options.thoughtMaxChars ?? 50} chars).`,
                oneOf: [{ type: "string" }, { type: "null" }],
              },
            }
          : {}),
      },
      additionalProperties: false,
    },
    category: "capability",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 10_000,
    handler: async (args, context) => {
      const turnId =
        typeof context?.turnId === "string" && context.turnId.length > 0
          ? context.turnId
          : null;
      if (turnId !== null && turnId !== lastImmediateTurnId) {
        lastImmediateTurnId = turnId;
        immediateDispatchesInTurn = 0;
      }
      const operation =
        args.operation === undefined ? "set" : String(args.operation);
      if (operation === "read") {
        const current = options.queue.peek(options.sessionKey);
        return {
          status: "completed",
          content: JSON.stringify({
            queued: current === null
              ? null
              : {
                  id: current.id,
                  skill: `${current.skill.namespace}/${current.skill.skillId}@${current.skill.version}`,
                  inputs: current.inputs,
                  ...(current.note === undefined ? {} : { note: current.note }),
                  queuedAt: current.queuedAt,
                },
          }),
        };
      }
      if (operation === "clear") {
        const cleared = options.queue.clear(options.sessionKey);
        return {
          status: "completed",
          content:
            cleared === null
              ? "No staged next skill was present."
              : `Cleared staged next skill ${cleared.skill.namespace}/${cleared.skill.skillId}@${cleared.skill.version} (${cleared.id}).`,
        };
      }
      if (operation !== "set") {
        return {
          status: "failed",
          content: `operation must be "set", "read", or "clear" (got "${operation}")`,
          metadata: { errorCode: "invalid_input" },
        };
      }
      if (args.inputs !== undefined && args.input !== undefined) {
        return {
          status: "failed",
          content: "skill__queue_next 'set' accepts either 'inputs' or 'input', not both",
          metadata: { errorCode: "invalid_input" },
        };
      }
      const resolved = readSkillRef(args.skill, options.resolveHandle);
      if ("error" in resolved) {
        return {
          status: "failed",
          content: resolved.error,
          metadata: { errorCode: "invalid_input" },
        };
      }
      const rawInputs =
        args.inputs === undefined && args.input === undefined
          ? {}
          : args.inputs !== undefined
            ? args.inputs
            : args.input;
      if (!isRecord(rawInputs)) {
        return {
          status: "failed",
          content: "skill__queue_next 'set' requires an inputs object",
          metadata: { errorCode: "invalid_input" },
        };
      }
      const note =
        args.note === undefined
          ? undefined
          : typeof args.note === "string"
            ? args.note.slice(0, 200)
            : undefined;
      const validation = await options.validateSkill(resolved, rawInputs);
      if (!validation.ok) {
        return {
          status: "failed",
          content: validation.message,
          metadata: { errorCode: "invalid_input" },
        };
      }
      const scopeEpoch = await options.currentScopeEpoch();
      const item: QueuedContinuation = {
        id: generateId("next"),
        skill: resolved,
        inputs: { ...rawInputs },
        ...(note === undefined || note.length === 0 ? {} : { note }),
        queuedAt: clock(),
        ...(scopeEpoch === undefined ? {} : { scopeEpoch }),
        ...(typeof context?.runId === "string" && context.runId.length > 0
          ? { sourceRunId: context.runId }
          : {}),
        ...(typeof context?.turnId === "string" && context.turnId.length > 0
          ? { sourceTurnId: context.turnId }
          : {}),
      };

      const activeNow = await options.hasActiveExecution();
      if (!activeNow && options.dispatchImmediately !== undefined) {
        if (turnId !== null && immediateDispatchesInTurn >= 1) {
          return {
            status: "failed",
            content:
              "No execution is currently running, and skill__queue_next already started an immediate continuation in this turn. End your turn to receive completion events, or call skill__execute explicitly if you intend to start another action.",
            metadata: { errorCode: "no_active_execution" },
          };
        }
        options.queue.clear(options.sessionKey);
        const started = await options.dispatchImmediately(item);
        if (!started.ok) {
          return {
            status: "failed",
            content: `No execution was running when queuing; immediate start failed: ${started.message}`,
            metadata: {
              errorCode: "execution_failed",
              ...(started.executionId === undefined
                ? {}
                : { continuationExecutionId: started.executionId }),
              ...(started.recorded === true
                ? { dispatchedImmediately: true }
                : {}),
            },
          };
        }
        if (turnId !== null) {
          immediateDispatchesInTurn += 1;
        }
        return {
          status: "completed",
          content: `No execution was running, so ${resolved.namespace}/${resolved.skillId}@${resolved.version} started immediately (continuation: ${started.executionId}). ${started.summary}. Mutating skill__execute and skill__sequence calls are now busy while ${started.executionId} runs (read-only Skills remain available); end your turn now with plain text (or non-execution / read-only tools) and wait for automatic completion notification — do not poll skill__status on this continuation id.`,
          metadata: {
            continuationExecutionId: started.executionId,
            dispatchedImmediately: true,
            yieldTurn: true,
          },
        };
      }

      const replaced = options.queue.stage(options.sessionKey, item);
      const label = `${resolved.namespace}/${resolved.skillId}@${resolved.version}`;
      return {
        status: "completed",
        content:
          `Staged next skill ${label} (${item.id}). It will start immediately when the active execution succeeds or a continue sequence finishes cleanly after only pre-staging failures` +
          (replaced === null
            ? "."
            : ` (replaced prior staged ${replaced.skill.skillId}).`) +
          " Mutating skill__execute and skill__sequence calls are busy while the active execution is still running (read-only Skills remain available); end your turn now with plain text (or non-execution / read-only tools).",
        metadata: {
          queuedId: item.id,
          skillId: resolved.skillId,
          ...(activeNow ? { yieldTurn: true } : {}),
        },
      };
    },
  };
}

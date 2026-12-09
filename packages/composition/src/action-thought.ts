/**
 * Pre-execution Action Thought observer (read-only observability).
 *
 * Wraps a ModelProvider so that immediately after provider.generate() resolves
 * — and strictly before the Agent Loop dispatches any toolCalls — a bounded
 * one-sentence intention (<= maxChars Unicode code points, default 50) is
 * emitted to the Session observer stream.
 *
 * Autonomy and reliability invariants:
 * - Never blocks, mutates, or fails a model response or tool execution.
 * - Never reads or exposes `response.reasoningContent`.
 * - Missing or over-length `thought` arguments never reject tool execution;
 *   oversized text is cleanly truncated at the projection seam.
 */

import type { AffectVector } from "@ludensagent/cognitive-resources/cognition/affect";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type {
  WorkingContext,
  WorkingContextStore,
} from "@ludensagent/core/context-state";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelRequest, ModelResponse, ToolCall } from "@ludensagent/core/protocol";
import {
  DEFAULT_ACTION_THOUGHT_MAX_CHARS,
  type SessionActionThoughtConfig,
} from "@ludensagent/composition/profiles";

export const ACTION_THOUGHT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "skill__execute",
  "skill__sequence",
  "skill__queue_next",
]);

export type AgentThoughtSource = "tool_thought" | "assistant_content";

export interface AgentThoughtGoalSnapshot {
  readonly projectGoal?: string | null;
  readonly affect?: { readonly labels: readonly string[]; readonly vector: AffectVector } | null;
  readonly goal: string | null;
  readonly nextStep: string | null;
}

export interface AgentThoughtEventData extends AgentThoughtGoalSnapshot {
  readonly thought: string;
  readonly action: string | null;
  readonly source: AgentThoughtSource;
  readonly runId?: string;
  readonly turnId?: string;
}

export interface ExtractedActionThought {
  readonly thought: string;
  readonly action: string | null;
  readonly source: AgentThoughtSource;
}

export interface ActionThoughtObserverOptions {
  readonly config: SessionActionThoughtConfig;
  readonly onThought: (event: AgentThoughtEventData) => void;
  readonly readAffectSnapshot?: () => AgentThoughtGoalSnapshot["affect"];
  /** Synchronous read-only goal/nextStep snapshot; never blocks or throws. */
  readonly readGoalSnapshot?: () => AgentThoughtGoalSnapshot | null;
  /** Optional handle resolver to format `sk_...` handles as readable skill labels. */
  readonly resolveSkillHandle?: (handle: string) => SkillRef | undefined;
}

const SENTENCE_END_PUNCTUATION = new Set(["。", "！", "？", "!", "?"]);
const CLAUSE_PUNCTUATION = new Set(["；", ";", "，", ","]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strips control characters and lightweight Markdown formatting, normalizes
 * whitespace, and truncates to at most `maxChars` Unicode code points.
 */
export function sanitizeAndTruncateThought(
  raw: string,
  maxChars = DEFAULT_ACTION_THOUGHT_MAX_CHARS
): string {
  const limit = Math.max(1, Math.floor(maxChars));
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[`*_~]+/g, "")
    .replace(/(?:^|\s)[#>]+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    return "";
  }
  const chars = Array.from(cleaned);
  if (chars.length <= limit) {
    return cleaned;
  }
  if (limit === 1) {
    return "…";
  }
  const head = chars.slice(0, limit - 1);
  const minRetain = Math.max(1, Math.ceil(limit * 0.5));
  for (let index = head.length - 1; index >= minRetain - 1; index -= 1) {
    const ch = head[index]!;
    if (SENTENCE_END_PUNCTUATION.has(ch)) {
      const candidate = head.slice(0, index + 1).join("").trimEnd();
      if (Array.from(candidate).length >= minRetain) {
        return candidate;
      }
    }
    if (CLAUSE_PUNCTUATION.has(ch)) {
      const candidate = head.slice(0, index).join("").trimEnd();
      if (Array.from(candidate).length >= minRetain) {
        return `${candidate}…`;
      }
    }
  }
  const trimmed = head.join("").trimEnd();
  return trimmed.length === 0 ? "…" : `${trimmed}…`;
}

function formatSkillLabel(
  raw: unknown,
  resolveSkillHandle?: (handle: string) => SkillRef | undefined
): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const resolved = resolveSkillHandle?.(trimmed);
    if (resolved !== undefined) {
      return `${resolved.namespace}/${resolved.skillId}@${resolved.version}`;
    }
    return trimmed;
  }
  if (isRecord(raw)) {
    const { namespace, skillId, version } = raw;
    if (
      typeof namespace === "string" &&
      namespace.length > 0 &&
      typeof skillId === "string" &&
      skillId.length > 0 &&
      typeof version === "string" &&
      version.length > 0
    ) {
      return `${namespace}/${skillId}@${version}`;
    }
  }
  return null;
}

function describeActionCall(
  call: ToolCall,
  resolveSkillHandle?: (handle: string) => SkillRef | undefined
): string {
  const args = isRecord(call.arguments) ? call.arguments : null;
  if (args === null) {
    return call.name;
  }
  if (call.name === "skill__execute" || call.name === "skill__queue_next") {
    const label = formatSkillLabel(args.skill, resolveSkillHandle);
    return label === null ? call.name : `${call.name}:${label}`;
  }
  if (call.name === "skill__sequence" && Array.isArray(args.steps)) {
    const first = args.steps[0];
    if (isRecord(first)) {
      const label = formatSkillLabel(first.skill, resolveSkillHandle);
      if (label !== null) {
        return args.steps.length > 1
          ? `${call.name}:${label}+${args.steps.length - 1}`
          : `${call.name}:${label}`;
      }
    }
  }
  return call.name;
}

/**
 * Extracts a display-safe brief thought from a ModelResponse without ever
 * inspecting `response.reasoningContent`.
 */
export function extractActionThought(
  response: ModelResponse,
  options: {
    readonly maxChars?: number;
    readonly emitOnTextOnlyStep?: boolean;
    readonly resolveSkillHandle?: (handle: string) => SkillRef | undefined;
  } = {}
): ExtractedActionThought | null {
  const maxChars = options.maxChars ?? DEFAULT_ACTION_THOUGHT_MAX_CHARS;
  const emitOnTextOnlyStep = options.emitOnTextOnlyStep ?? true;
  const actionCalls = (response.toolCalls ?? []).filter((call) =>
    ACTION_THOUGHT_TOOL_NAMES.has(call.name)
  );

  // Priority 1: explicit `thought` argument on an action tool call.
  for (const call of actionCalls) {
    if (!isRecord(call.arguments)) {
      continue;
    }
    const rawThought = call.arguments.thought;
    if (typeof rawThought !== "string") {
      continue;
    }
    const thought = sanitizeAndTruncateThought(rawThought, maxChars);
    if (thought.length > 0) {
      return {
        thought,
        action: describeActionCall(call, options.resolveSkillHandle),
        source: "tool_thought",
      };
    }
  }

  // Priority 2: fallback to assistant.content when action tool(s) omitted thought.
  if (actionCalls.length > 0) {
    if (typeof response.content === "string") {
      const thought = sanitizeAndTruncateThought(response.content, maxChars);
      if (thought.length > 0) {
        return {
          thought,
          action: describeActionCall(actionCalls[0]!, options.resolveSkillHandle),
          source: "assistant_content",
        };
      }
    }
    return null;
  }

  // Priority 3: text-only / planning step fallback when enabled.
  if (emitOnTextOnlyStep && typeof response.content === "string") {
    const thought = sanitizeAndTruncateThought(response.content, maxChars);
    if (thought.length > 0) {
      return {
        thought,
        action: null,
        source: "assistant_content",
      };
    }
  }
  return null;
}

/** Projects the active WorkingContext into a compact read-only goal snapshot. */
export function goalSnapshotFromWorkingContext(
  workspace: WorkingContext | null | undefined
): AgentThoughtGoalSnapshot {
  if (workspace === null || workspace === undefined) {
    return { goal: null, nextStep: null };
  }
  const goal =
    typeof workspace.goal === "string" && workspace.goal.trim().length > 0
      ? workspace.goal.trim()
      : null;
  const nextStepItem =
    workspace.checklist?.find(
      (item) => item.status === "active" && item.text.trim().length > 0
    ) ??
    workspace.checklist?.find(
      (item) => item.status === "pending" && item.text.trim().length > 0
    );
  return {
    goal,
    nextStep: nextStepItem === undefined ? null : nextStepItem.text.trim(),
  };
}

/**
 * Read-through adapter over a WorkingContextStore that keeps a synchronous
 * snapshot of the currently active open workspace for zero-latency
 * pre-execution thought enrichment. Updating an inactive workspace after the
 * active workspace has been closed/suspended never resurrects a stale goal.
 */
export function createGoalSnapshotWorkingContextStore(
  inner: WorkingContextStore
): {
  readonly store: WorkingContextStore;
  readonly readGoalSnapshot: () => AgentThoughtGoalSnapshot;
} {
  let cachedActive: WorkingContext | null = null;
  const projectGoals = new Map<string, string>();
  const rememberProject = (ws: WorkingContext | null) => {
    if (ws?.horizon === "project") {
      if (ws.lifecycle === "closed") projectGoals.delete(ws.workspaceId);
      else projectGoals.set(ws.workspaceId, ws.goal ?? ws.summary);
    }
  };
  const syncIfActive = (updated: WorkingContext): void => {
    rememberProject(updated);
    if (cachedActive?.workspaceId === updated.workspaceId) {
      cachedActive = updated.lifecycle === "open" ? updated : null;
    }
  };
  return {
    readGoalSnapshot: () => {
      const projectGoal = cachedActive?.horizon === "stage" && cachedActive.parentWorkspaceId
        ? projectGoals.get(cachedActive.parentWorkspaceId) : undefined;
      return { ...goalSnapshotFromWorkingContext(cachedActive), ...(projectGoal !== undefined && { projectGoal }) };
    },
    store: {
      async create(input) {
        const created = await inner.create(input);
        rememberProject(created);
        if (input.select !== false) {
          cachedActive = created.lifecycle === "open" ? created : null;
        }
        return created;
      },
      async get(sessionId, workspaceId) {
        const workspace = await inner.get(sessionId, workspaceId);
        rememberProject(workspace);
        return workspace;
      },
      list: (sessionId, listOptions) => inner.list(sessionId, listOptions),
      async update(input) {
        const updated = await inner.update(input);
        syncIfActive(updated);
        return updated;
      },
      async setLifecycle(input) {
        const updated = await inner.setLifecycle(input);
        syncIfActive(updated);
        return updated;
      },
      async select(sessionId, workspaceId, options) {
        const selected = await inner.select(sessionId, workspaceId, options);
        rememberProject(selected);
        cachedActive = selected.lifecycle === "open" ? selected : null;
        return selected;
      },
      async getActive(sessionId) {
        const active = await inner.getActive(sessionId);
        cachedActive =
          active !== null && active.lifecycle === "open" ? active : null;
        return active;
      },
      submitCandidate: (input) => inner.submitCandidate(input),
      async publishCandidate(sessionId, workspaceId, operationId, receipt) {
        const updated = await inner.publishCandidate(
          sessionId,
          workspaceId,
          operationId,
          receipt
        );
        syncIfActive(updated);
        return updated;
      },
      hasPublishedOperation: (sessionId, workspaceId, operationId) =>
        inner.hasPublishedOperation(sessionId, workspaceId, operationId),
      getCandidate: (sessionId, workspaceId, operationId) =>
        inner.getCandidate(sessionId, workspaceId, operationId),
      ...(inner.carryOverSession === undefined
        ? {}
        : (() => {
            const carryOver = inner.carryOverSession;
            return {
              async carryOverSession(fromSessionId, toSessionId) {
                const count = await carryOver(fromSessionId, toSessionId);
                if (count > 0) {
                  const active = await inner.getActive(toSessionId);
                  cachedActive =
                    active !== null && active.lifecycle === "open"
                      ? active
                      : null;
                }
                return count;
              },
            };
          })()),
    },
  };
}

function metadataString(
  request: ModelRequest,
  key: string
): string | undefined {
  const value = request.metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Decorates a ModelProvider to emit `AgentThoughtEventData` synchronously as
 * soon as `generate()` resolves, strictly before tool execution begins.
 */
export function wrapModelProviderForActionThought(
  provider: ModelProvider,
  options: ActionThoughtObserverOptions
): ModelProvider {
  if (!options.config.enabled) {
    return provider;
  }
  const maxChars = options.config.maxChars ?? DEFAULT_ACTION_THOUGHT_MAX_CHARS;
  const emitOnTextOnlyStep = options.config.emitOnTextOnlyStep ?? true;
  return {
    id: provider.id,
    ...(provider.capabilities === undefined
      ? {}
      : { capabilities: provider.capabilities }),
    async generate(request, signal) {
      const response = await provider.generate(request, signal);
      try {
        const extracted = extractActionThought(response, {
          maxChars,
          emitOnTextOnlyStep,
          ...(options.resolveSkillHandle === undefined
            ? {}
            : { resolveSkillHandle: options.resolveSkillHandle }),
        });
        if (extracted !== null) {
          let snapshot: AgentThoughtGoalSnapshot = {
            goal: null,
            nextStep: null,
          };
          try {
            snapshot = options.readGoalSnapshot?.() ?? snapshot;
          } catch {
            // Goal snapshot lookup must never interfere with model responses.
          }
          const runId = metadataString(request, "runId");
          const turnId = metadataString(request, "turnId");
          const affect = options.readAffectSnapshot ? options.readAffectSnapshot() : snapshot.affect;
          options.onThought({
            ...(affect !== undefined && { affect }),
            ...(snapshot.projectGoal !== undefined && { projectGoal: snapshot.projectGoal }),
            thought: extracted.thought,
            goal: snapshot.goal,
            nextStep: snapshot.nextStep,
            action: extracted.action,
            source: extracted.source,
            ...(runId === undefined ? {} : { runId }),
            ...(turnId === undefined ? {} : { turnId }),
          });
        }
      } catch {
        // Observability failures must never affect the ModelResponse.
      }
      return response;
    },
  };
}

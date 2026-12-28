import {
  isMessageRole,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { MindTrigger } from "@ludensagent/core/session/types.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import {
  hasMalformedTextEncoding,
  MAX_THINKING_GUIDANCE_CHARS,
} from "@ludensagent/core/context/guidance.ts";
import { SLID_HISTORY_BRIDGE_ENTRY_ID } from "@ludensagent/core/context/history-bridge.ts";
import { contextProfileFieldIssue } from "@ludensagent/core/context/profile.ts";
import { DEFAULT_TAIL_BUDGET_RATIO } from "@ludensagent/core/context/types.ts";
import type {
  ContextEntry,
  ContextEntryOrigin,
  ContextExternalExecutionFact,
  ContextFocus,
  ContextHistoryTrimReasonKind,
  ContextMessageGroup,
  ContextSelectionDropReason,
  ContextSelectionRequest,
  ContextSelectionResult,
  ContextSignal,
} from "@ludensagent/core/context/types.ts";
import { estimateEntryTokens } from "@ludensagent/core/context/token-estimator.ts";
import {
  parseContextEntry,
  parseContextSignal,
  validateContextFocus,
} from "@ludensagent/core/context/validation.ts";

const FRESHNESS_RANK = {
  current: 3,
  recent: 2,
  historical: 1,
  unknown: 0,
} as const;

/**
 * After the retained history exceeds its high token watermark, trim down to
 * this share of the history pool. The headroom keeps the start stable across
 * small appends instead of moving it on every call.
 */
const HISTORY_RETAIN_TOKEN_RATIO = 0.8;

function invalid(message: string): ContextError {
  return new ContextError("invalid_context", message);
}

function invalidRequest(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

/** Maps caller-supplied payload validation into request errors. */
function parseCallerInput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ContextError && error.code === "invalid_context") {
      throw new ContextError("invalid_request", error.message, {
        cause: error,
      });
    }
    throw error;
  }
}

function validateTrigger(trigger: unknown): asserts trigger is MindTrigger {
  if (!isRecord(trigger) || typeof trigger.type !== "string") {
    throw invalidRequest("selection trigger is invalid");
  }
  switch (trigger.type) {
    case "user_input":
      if (!isNonEmptyString(trigger.content)) {
        throw invalidRequest("selection trigger.content is invalid");
      }
      return;
    case "game_event":
      if (!isNonEmptyString(trigger.event)) {
        throw invalidRequest("selection trigger.event is invalid");
      }
      return;
    case "execution_completed":
    case "execution_failed":
      if (!isNonEmptyString(trigger.externalExecutionId)) {
        throw invalidRequest("selection trigger.externalExecutionId is invalid");
      }
      return;
    case "scheduled":
      if (!isNonEmptyString(trigger.reason)) {
        throw invalidRequest("selection trigger.reason is invalid");
      }
      return;
    default:
      throw invalidRequest("selection trigger.type is invalid");
  }
}

function validateSelectionInput(request: unknown): void {
  if (!isRecord(request)) {
    throw invalidRequest("selection request must be an object");
  }
  const profile = request.profile;
  if (!isRecord(profile)) {
    throw invalidRequest("selection profile must be an object");
  }
  if (profile.mode !== "fast" && profile.mode !== "deliberate") {
    throw invalidRequest("selection profile.mode is invalid");
  }
  if (!isRecord(profile.budget)) {
    throw invalidRequest("selection profile.budget is invalid");
  }
  if (
    !isPositiveInteger(profile.budget.maxInputTokens) ||
    !isPositiveInteger(profile.budget.maxOutputTokens)
  ) {
    throw invalidRequest("selection profile budget is invalid");
  }
  if (!isNonNegativeInteger(profile.maxHistoryMessages)) {
    throw invalidRequest("selection profile.maxHistoryMessages is invalid");
  }
  const profileIssue = contextProfileFieldIssue(profile);
  if (profileIssue !== undefined) {
    throw invalidRequest(`selection profile: ${profileIssue}`);
  }
  if (!isNonNegativeInteger(profile.maxDynamicEntries)) {
    throw invalidRequest("selection profile.maxDynamicEntries is invalid");
  }
  if (
    profile.maxToolDefinitions !== undefined &&
    !isPositiveInteger(profile.maxToolDefinitions)
  ) {
    throw invalidRequest("selection profile.maxToolDefinitions is invalid");
  }
  if (profile.retrieval !== "minimal" && profile.retrieval !== "full") {
    throw invalidRequest("selection profile.retrieval is invalid");
  }
  if (!isNonNegativeInteger(request.fixedTokens)) {
    throw invalidRequest("selection fixedTokens is invalid");
  }
  if (!isNonNegativeInteger(request.now)) {
    throw invalidRequest("selection now is invalid");
  }
  if (!Array.isArray(request.groups)) {
    throw invalidRequest("selection groups must be an array");
  }
  const groupIds = new Set<string>();
  const messageIds = new Set<string>();
  for (const [index, group] of request.groups.entries()) {
    if (!isRecord(group)) {
      throw invalidRequest(`selection groups[${index}] must be an object`);
    }
    if (!isNonEmptyString(group.id)) {
      throw invalidRequest(`selection groups[${index}].id is invalid`);
    }
    if (groupIds.has(group.id)) {
      throw invalidRequest(`selection groups[${index}] has a duplicate id`);
    }
    groupIds.add(group.id);
    if (!Array.isArray(group.messages)) {
      throw invalidRequest(`selection groups[${index}].messages is invalid`);
    }
    for (const [messageIndex, message] of group.messages.entries()) {
      if (
        !isRecord(message) ||
        !isNonEmptyString(message.id) ||
        !isMessageRole(message.role) ||
        !isNonNegativeInteger(message.createdAt)
      ) {
        throw invalidRequest(
          `selection groups[${index}].messages[${messageIndex}] is invalid`
        );
      }
      if (messageIds.has(message.id)) {
        throw invalidRequest(
          `selection groups[${index}].messages[${messageIndex}] has a duplicate id`
        );
      }
      messageIds.add(message.id);
    }
    if (
      typeof group.pinned !== "boolean" ||
      typeof group.complete !== "boolean"
    ) {
      throw invalidRequest(`selection groups[${index}] flags are invalid`);
    }
    if (!isNonNegativeInteger(group.tokenCount)) {
      throw invalidRequest(`selection groups[${index}].tokenCount is invalid`);
    }
  }
  if (!Array.isArray(request.activeExecutions)) {
    throw invalidRequest("selection activeExecutions must be an array");
  }
  for (const [index, fact] of request.activeExecutions.entries()) {
    if (!isRecord(fact) || !isNonEmptyString(fact.externalExecutionId)) {
      throw invalidRequest(
        `selection activeExecutions[${index}] is invalid`
      );
    }
    if (
      fact.status !== "running" &&
      fact.status !== "completed" &&
      fact.status !== "failed" &&
      fact.status !== "cancelled" &&
      fact.status !== "unknown"
    ) {
      throw invalidRequest(
        `selection activeExecutions[${index}].status is invalid`
      );
    }
    if (
      fact.capability !== undefined &&
      !isNonEmptyString(fact.capability)
    ) {
      throw invalidRequest(
        `selection activeExecutions[${index}].capability is invalid`
      );
    }
  }
  const estimator = request.estimator;
  if (
    !isRecord(estimator) ||
    typeof estimator.estimateText !== "function" ||
    typeof estimator.estimateMessage !== "function" ||
    typeof estimator.estimateTool !== "function"
  ) {
    throw invalidRequest("selection estimator is invalid");
  }
  if (request.signals !== undefined && !Array.isArray(request.signals)) {
    throw invalidRequest("selection signals must be an array");
  }
  if (
    request.retrievedEntries !== undefined &&
    !Array.isArray(request.retrievedEntries)
  ) {
    throw invalidRequest("selection retrievedEntries must be an array");
  }
  if (
    request.currentTurnId !== undefined &&
    !isNonEmptyString(request.currentTurnId)
  ) {
    throw invalidRequest("selection currentTurnId is invalid");
  }
  if (request.thinkingGuidance !== undefined) {
    if (
      typeof request.thinkingGuidance !== "string" ||
      hasMalformedTextEncoding(request.thinkingGuidance)
    ) {
      throw invalidRequest("selection thinkingGuidance is invalid");
    }
    if (request.thinkingGuidance.length > MAX_THINKING_GUIDANCE_CHARS) {
      throw invalidRequest(
        `selection thinkingGuidance exceeds ${MAX_THINKING_GUIDANCE_CHARS} characters`
      );
    }
  }
  if (
    request.isContinuationCall !== undefined &&
    typeof request.isContinuationCall !== "boolean"
  ) {
    throw invalidRequest("selection isContinuationCall is invalid");
  }
  validateContextFocus(request.focus);
  validateTrigger(request.trigger);
}

function budgetExhausted(
  message: string,
  details: Record<string, unknown>
): ContextError {
  return new ContextError("budget_exhausted", message, { details });
}

function runtimeEntry(
  entry: Omit<ContextEntry, "provenance" | "freshness" | "origin"> & {
    provenance?: ContextEntry["provenance"];
    freshness?: ContextEntry["freshness"];
  },
  origin: ContextEntryOrigin
): ContextEntry {
  return {
    ...entry,
    provenance: entry.provenance ?? "source",
    freshness: entry.freshness ?? "current",
    origin,
  };
}

function focusEntries(
  focus: ContextFocus,
  executions: ContextExternalExecutionFact[],
  now: number
): ContextEntry[] {
  const entries: ContextEntry[] = [];

  if (focus.goal !== undefined) {
    const goal = focus.goal;
    const constraints = goal.constraints ?? [];
    const lines = [`Goal: ${goal.description}`];
    if (goal.status !== undefined) {
      lines.push(`Status: ${goal.status}`);
    }
    if (constraints.length > 0) {
      lines.push("Constraints:");
      for (const constraint of constraints) {
        lines.push(`- ${constraint}`);
      }
    }
    entries.push(
      runtimeEntry({
        id: `goal:${goal.id}`,
        type: "state",
        source: "cognitive",
        sourceId: goal.id,
        title: "Goal",
        content: lines.join("\n"),
        createdAt: now,
        importance: 3,
        references: [
          `goal:${goal.id}`,
          ...constraints.map((_, index) => `constraint:${goal.id}:${index}`),
        ],
      }, "focus")
    );
  }

  const workspaceBody = focus.stateBody ?? "";
  const hasWorkspaceBody = workspaceBody.trim().length > 0;
  if (hasWorkspaceBody) {
    entries.push(runtimeEntry({
      id: "state:workspace-body",
      type: "state",
      source: "runtime",
      title: "Workspace context",
      content: workspaceBody,
      createdAt: now,
      importance: 2,
    }, "runtime"));
  }

  const summary = focus.stateSummary === undefined ? undefined :
    runtimeEntry({
      id: "state:summary",
      type: "state",
      source: "runtime",
      title: "Current state",
      content: focus.stateSummary,
      createdAt: now,
      importance: 2,
    }, "focus");
  if (summary && !hasWorkspaceBody) entries.push(summary);

  if (
    focus.activeTaskIds !== undefined &&
    focus.activeTaskIds.length > 0
  ) {
    entries.push(
      runtimeEntry({
        id: "state:tasks",
        type: "state",
        source: "runtime",
        title: "Active tasks",
        content: `Active tasks: ${focus.activeTaskIds.join(", ")}`,
        createdAt: now,
        importance: 2,
        references: focus.activeTaskIds.map((id) => `task:${id}`),
      }, "focus")
    );
  }

  for (const decision of focus.importantDecisions ?? []) {
    entries.push(
      runtimeEntry({
        id: `decision:${decision.id}`,
        type: "decision",
        source: "cognitive",
        sourceId: decision.id,
        title: "Decision",
        content: `Decision: ${decision.summary}`,
        createdAt: now,
        importance: 3,
        references: [
          ...(decision.references ?? []),
          `decision:${decision.id}`,
        ],
      }, "focus")
    );
  }

  const confirmedExecutions = executions.filter(
    (execution) => execution.status !== "unknown"
  );
  const unconfirmedExecutions = executions.filter(
    (execution) => execution.status === "unknown"
  );

  for (const execution of confirmedExecutions) {
    entries.push(
      runtimeEntry({
        id: `execution:${execution.externalExecutionId}`,
        type: "execution",
        source: "execution",
        sourceId: execution.externalExecutionId,
        title: "External execution",
        content: [
          `External execution ${execution.externalExecutionId} is ${execution.status}.`,
          ...(execution.capability === undefined
            ? []
            : [`Capability: ${execution.capability}`]),
        ].join("\n"),
        createdAt: now,
        importance: 2,
        references: [`execution:${execution.externalExecutionId}`],
      }, "focus")
    );
  }

  // Keep recent unconfirmed executions in detail and summarize older ones.
  const MAX_UNCONFIRMED_EXECUTIONS = 2;
  const recentUnconfirmed = unconfirmedExecutions.slice(
    -MAX_UNCONFIRMED_EXECUTIONS
  );
  const olderUnconfirmed = unconfirmedExecutions.slice(
    0,
    Math.max(0, unconfirmedExecutions.length - MAX_UNCONFIRMED_EXECUTIONS)
  );

  for (const execution of recentUnconfirmed) {
    entries.push(
      runtimeEntry({
        id: `execution:${execution.externalExecutionId}`,
        type: "execution",
        source: "execution",
        sourceId: execution.externalExecutionId,
        title: "Unconfirmed execution (not active)",
        content: [
          `External execution ${execution.externalExecutionId} is unknown (not confirmed running; verify current state directly rather than waiting).`,
          ...(execution.capability === undefined
            ? []
            : [`Capability: ${execution.capability}`]),
        ].join("\n"),
        createdAt: now,
        importance: 2,
        references: [`execution:${execution.externalExecutionId}`],
      }, "runtime")
    );
  }

  if (olderUnconfirmed.length > 0) {
    const sampleIds = olderUnconfirmed
      .slice(-4)
      .map((execution) => execution.externalExecutionId);
    const suffix =
      olderUnconfirmed.length > sampleIds.length
        ? `, +${olderUnconfirmed.length - sampleIds.length} older`
        : "";
    entries.push(
      runtimeEntry({
        id: "execution:unconfirmed-overflow",
        type: "execution",
        source: "execution",
        title: "Additional unconfirmed executions",
        content: `${olderUnconfirmed.length} older unconfirmed execution(s) omitted from detail (not confirmed running; latest: ${sampleIds.join(", ")}${suffix}).`,
        createdAt: now,
        importance: 1,
        references: sampleIds.map((id) => `execution:${id}`),
      }, "runtime")
    );
  }

  if (summary && hasWorkspaceBody) entries.push(summary);
  return entries;
}

const MAX_TRIGGER_SUMMARY_CHARS = 1_200;

/**
 * Extracts validated `{ eventIds, summary }` from a P5 `buildGameEventTrigger`
 * metadata payload (`{ eventIds: string[], summary: string, urgency?: ... }`).
 * Arbitrary unknown payloads without non-empty `eventIds` and `summary` are
 * never serialized.
 */
function readWakeupTriggerPayload(payload: unknown):
  | {
      readonly eventIds: readonly string[];
      readonly summary: string;
    }
  | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  if (
    !Array.isArray(record.eventIds) ||
    record.eventIds.length === 0 ||
    !record.eventIds.every((id) => typeof id === "string" && id.length > 0) ||
    typeof record.summary !== "string"
  ) {
    return undefined;
  }
  const normalized = record.summary.replace(/[\r\n\u0085\u2028\u2029]+/g, " ").trim();
  if (normalized.length === 0) {
    return undefined;
  }
  return {
    eventIds: record.eventIds,
    summary:
      normalized.length <= MAX_TRIGGER_SUMMARY_CHARS
        ? normalized
        : `${normalized.slice(0, MAX_TRIGGER_SUMMARY_CHARS - 3)}...`,
  };
}

function triggerEntry(
  trigger: MindTrigger,
  now: number,
  wakeup?: ReturnType<typeof readWakeupTriggerPayload>,
  isContinuationCall = false
): ContextEntry | undefined {
  switch (trigger.type) {
    case "user_input":
      return undefined;
    case "game_event": {
      if (isContinuationCall) {
        return runtimeEntry({
          id: "trigger:event",
          type: "event",
          source: "event",
          title: "Continuing turn (game event)",
          content: `Continuing current turn (initial game event: ${trigger.event}; handle the latest tool results above — this is not a new event).`,
          createdAt: now,
          importance: 2,
        }, "trigger");
      }
      const parsed = wakeup ?? readWakeupTriggerPayload(trigger.payload);
      return runtimeEntry({
        id: "trigger:event",
        type: "event",
        source: "event",
        title: "Game event",
        content: [
          `Game event: ${trigger.event}`,
          parsed !== undefined
            ? `Summary: ${parsed.summary}`
            : "Payload omitted: unknown payloads are not serialized into context.",
        ].join("\n"),
        createdAt: now,
        importance: 2,
      }, "trigger");
    }
    case "execution_completed":
    case "execution_failed": {
      const reference = `execution:${trigger.externalExecutionId}`;
      const completed = trigger.type === "execution_completed";
      if (isContinuationCall) {
        return runtimeEntry({
          id: `trigger:${reference}`,
          type: "execution",
          source: "execution",
          sourceId: trigger.externalExecutionId,
          title: completed
            ? "Continuing turn (execution completed)"
            : "Continuing turn (execution failed)",
          content: `Continuing current turn (initial trigger: external execution ${trigger.externalExecutionId} ${
            completed ? "completed" : "failed"
          }; handle the latest tool results above).`,
          createdAt: now,
          importance: 2,
          references: [reference],
        }, "trigger");
      }
      return runtimeEntry({
        id: `trigger:${reference}`,
        type: "execution",
        source: "execution",
        sourceId: trigger.externalExecutionId,
        title: completed ? "Execution completed" : "Execution failed",
        content: [
          `External execution ${trigger.externalExecutionId} ${
            completed ? "completed" : "failed"
          }.`,
          completed
            ? "Result details omitted: unknown results are not serialized into context."
            : "Error details omitted: unknown errors are not serialized into context.",
        ].join("\n"),
        createdAt: now,
        importance: 2,
        references: [reference],
      }, "trigger");
    }
    case "scheduled":
      if (isContinuationCall) {
        return runtimeEntry({
          id: "trigger:scheduled",
          type: "event",
          source: "runtime",
          title: "Continuing turn (scheduled trigger)",
          content: `Continuing current turn (initial trigger: ${trigger.reason}; handle the latest tool results above — this is not a new wakeup).`,
          createdAt: now,
          importance: 1,
        }, "trigger");
      }
      return runtimeEntry({
        id: "trigger:scheduled",
        type: "event",
        source: "runtime",
        title: "Scheduled trigger",
        content: `Scheduled trigger: ${trigger.reason}`,
        createdAt: now,
        importance: 1,
      }, "trigger");
  }
}

const SIGNAL_TYPES: Record<ContextSignal["kind"], ContextEntry["type"]> = {
  event: "event",
  observation: "observation",
  execution: "execution",
  external: "observation",
};

const SIGNAL_SOURCES: Record<ContextSignal["kind"], ContextEntry["source"]> = {
  event: "event",
  observation: "runtime",
  execution: "execution",
  external: "external",
};

const SIGNAL_IMPORTANCE: Record<ContextSignal["kind"], number> = {
  event: 2,
  observation: 2,
  execution: 2,
  external: 1,
};

function isTurnStartOnlySignal(signalId: string): boolean {
  return (
    signalId.startsWith("session:") &&
    (signalId.endsWith(":idle_heartbeat") || signalId.includes(":offline:"))
  );
}

function isAgentWakeupSignal(signalId: string): boolean {
  return signalId.startsWith("session:") && signalId.includes(":agent_wakeup:");
}

function signalEntry(
  signal: ContextSignal,
  isContinuationCall = false
): ContextEntry {
  const type = SIGNAL_TYPES[signal.kind];
  const source = SIGNAL_SOURCES[signal.kind];
  const continuationWakeup =
    isContinuationCall && isAgentWakeupSignal(signal.id);
  const title = continuationWakeup
    ? `initial turn-start wakeup note${
        signal.source === undefined ? "" : ` from ${signal.source}`
      } (same turn continuing)`
    : [
        signal.kind === type ? undefined : signal.kind,
        signal.source === undefined ? undefined : `from ${signal.source}`,
      ].filter(Boolean).join(" ");
  return runtimeEntry({
    id: `signal:${signal.id}`,
    type,
    source,
    sourceId: signal.id,
    ...(signal.anchorScope === undefined ? {} : { anchorScope: signal.anchorScope }),
    ...(title === "" ? {} : { title }),
    content: continuationWakeup
      ? `[Initial turn-start wakeup note — same turn continuing, not a new wakeup] ${signal.summary}`
      : signal.summary,
    ...(continuationWakeup ? { freshness: "recent" as const } : {}),
    createdAt: signal.createdAt,
    importance: SIGNAL_IMPORTANCE[signal.kind],
    ...(signal.references === undefined
      ? {}
      : { references: [...signal.references] }),
  }, "signal");
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortSignals(signals: ContextSignal[]): ContextSignal[] {
  return [...signals].sort(
    (a, b) =>
      SIGNAL_IMPORTANCE[b.kind] - SIGNAL_IMPORTANCE[a.kind] ||
      b.createdAt - a.createdAt ||
      compareIds(a.id, b.id)
  );
}

function sortRetrieved(entries: ContextEntry[]): ContextEntry[] {
  return [...entries].sort(
    (a, b) =>
      (b.importance ?? 1) - (a.importance ?? 1) ||
      Number(b.id === SLID_HISTORY_BRIDGE_ENTRY_ID) -
        Number(a.id === SLID_HISTORY_BRIDGE_ENTRY_ID) ||
      FRESHNESS_RANK[b.freshness] - FRESHNESS_RANK[a.freshness] ||
      b.createdAt - a.createdAt ||
      compareIds(a.id, b.id)
  );
}


/**
 * Selects context within a hard input budget.
 *
 * Mandatory focus and trigger-derived facts are protected, as is the pinned
 * current turn. Signals and retrieved entries are optional and share the tail
 * budget; when they do not fit, they are dropped instead of displacing
 * history. History is selected by complete message groups only.
 */
export function selectContext(
  request: ContextSelectionRequest
): ContextSelectionResult {
  validateSelectionInput(request);
  const signals = parseCallerInput(() =>
    (request.signals ?? []).map((signal, index) =>
      parseContextSignal(signal, `signals[${index}]`)
    )
  );
  const retrievedEntries = parseCallerInput(() =>
    (request.retrievedEntries ?? []).map((entry, index) =>
      parseContextEntry(entry, `retrievedEntries[${index}]`)
    )
  );

  const {
    profile,
    trigger,
    focus,
    groups,
    activeExecutions,
    estimator,
    fixedTokens,
    now,
  } = request;
  const budget = profile.budget.maxInputTokens;
  if (fixedTokens > budget) {
    throw budgetExhausted("fixed prompt and tool tokens exceed the budget", {
      budget,
      fixedTokens,
    });
  }

  const triggerExecutionId =
    trigger.type === "execution_completed" ||
    trigger.type === "execution_failed"
      ? trigger.externalExecutionId
      : undefined;
  const executionFacts: ContextExternalExecutionFact[] = [];
  const seenExecutionIds = new Set<string>();
  const addExecutionFact = (fact: ContextExternalExecutionFact): void => {
    if (
      fact.externalExecutionId === triggerExecutionId ||
      seenExecutionIds.has(fact.externalExecutionId)
    ) {
      return;
    }
    seenExecutionIds.add(fact.externalExecutionId);
    executionFacts.push(fact);
  };
  for (const fact of activeExecutions) {
    addExecutionFact(fact);
  }
  for (const externalExecutionId of focus.activeExternalExecutionIds ?? []) {
    addExecutionFact({ externalExecutionId, status: "unknown" });
  }

  const focusDynamic = focusEntries(focus, executionFacts, now);
  const focusIds = new Set<string>();
  for (const entry of focusDynamic) {
    if (focusIds.has(entry.id)) {
      throw invalid(`duplicate focus entry id ${entry.id}`);
    }
    focusIds.add(entry.id);
  }
  const isContinuationCall = request.isContinuationCall === true;
  const wakeupPayload =
    trigger.type === "game_event"
      ? readWakeupTriggerPayload(trigger.payload)
      : undefined;
  const derivedTrigger = triggerEntry(
    trigger,
    now,
    wakeupPayload,
    isContinuationCall
  );
  const requiredDynamic = [
    ...focusDynamic,
    ...(derivedTrigger === undefined ? [] : [derivedTrigger]),
  ];
  const trimmedThinkingGuidance = request.thinkingGuidance?.trim() ?? "";
  const thinkingGuidanceTokens =
    trimmedThinkingGuidance.length === 0
      ? 0
      : estimator.estimateMessage({
          id: "ctx_thinking_guidance",
          role: "user",
          content: trimmedThinkingGuidance,
          createdAt: now,
        });
  const requiredTokens =
    requiredDynamic.reduce(
      (total, entry) => total + estimateEntryTokens(entry, estimator),
      0
    ) + thinkingGuidanceTokens;

  const pinnedGroups = groups.filter((group) => group.pinned);
  for (const group of pinnedGroups) {
    if (!group.complete) {
      throw invalid(
        `current turn group ${group.id} has unresolved tool results`
      );
    }
  }
  if (trigger.type === "user_input") {
    const pinnedUserMessages = pinnedGroups.flatMap((group) =>
      group.messages.filter((message) => message.role === "user")
    );
    if (pinnedUserMessages.length === 0) {
      throw invalid(
        "the current user input is not present in the transcript"
      );
    }
    const matchesInput =
      pinnedUserMessages.some((message) => message.content === trigger.content) ||
      (request.currentTurnId !== undefined &&
        pinnedUserMessages.some(
          (message) => message.metadata?.turnId === request.currentTurnId
        ));
    if (!matchesInput) {
      throw invalid(
        "the pinned user message does not match the current input"
      );
    }
  }
  const pinnedTokens = pinnedGroups.reduce(
    (total, group) => total + group.tokenCount,
    0
  );
  const mandatoryTokens = requiredTokens + pinnedTokens;
  const remainingAfterMandatory = budget - fixedTokens - mandatoryTokens;
  if (remainingAfterMandatory < 0) {
    throw budgetExhausted(
      "focus, current turn, or current trigger exceeds the input budget",
      { budget, fixedTokens, requiredTokens, pinnedTokens }
    );
  }

  // The tail has its own share of the budget. Focus and the trigger are
  // mandatory and protected; signals and retrieval must fit the remainder.
  // History is budgeted after the tail, so retrieval can never displace it.
  const tailBudgetRatio =
    profile.tailBudgetRatio ?? DEFAULT_TAIL_BUDGET_RATIO;
  const tailBudget = Math.floor(
    (budget - fixedTokens - pinnedTokens) * tailBudgetRatio
  );
  const optionalTailLimit = Math.max(0, tailBudget - requiredTokens);

  const optionalSignalCap = profile.maxDynamicEntries;
  const droppedEntries: Array<{
    entry: ContextEntry;
    reason: ContextSelectionDropReason;
  }> = [];
  const selectedSignals: ContextEntry[] = [];
  const seenDynamicIds = new Set(requiredDynamic.map((entry) => entry.id));
  const seenRetrievedIds = new Set(seenDynamicIds);
  const candidateRetrievedCount = retrievedEntries.filter((entry) => {
    if (seenRetrievedIds.has(entry.id)) return false;
    seenRetrievedIds.add(entry.id);
    return true;
  }).length;
  // Reserve a small Continuity/Memory floor against ambient observation/external
  // signals when capacity allows so 14+ live observations cannot starve
  // slid-history-bridge or recalled memories to zero; unused slots backfill below.
  const reservedRetrievedSlots =
    candidateRetrievedCount === 0 || optionalSignalCap < 4
      ? 0
      : Math.min(
          candidateRetrievedCount,
          optionalSignalCap >= 12 ? 3 : optionalSignalCap >= 8 ? 2 : 1
        );
  const ambientSignalCap = optionalSignalCap - reservedRetrievedSlots;
  let signalTokens = 0;
  const orderedSignals = sortSignals(signals);
  const terminalExecutionIds = new Set(orderedSignals
    .map(({ id }) => /^continuation:terminal:(.+):[^:]+$/.exec(id)?.[1])
    .filter(id => id !== undefined));
  // Admit the two parts as one observation at the original snapshot's
  // priority. Split it only with spare capacity, so it cannot displace pose,
  // another signal, or a retrieved fact merely by consuming a second slot.
  const pose = orderedSignals.find((item) => item.id === "session.state-snapshot" && item.kind === "observation" && item.source === "world");
  const assets = orderedSignals.find((item) => item.id === "session.state-inventory" && item.kind === "observation" && item.source === "world");
  const snapshot = pose && assets ? {
    pose: signalEntry(pose),
    assets: signalEntry(assets),
    combined: signalEntry({
      ...pose,
      summary: `${pose.summary}\n${assets.summary}`,
      references: [...(pose.references ?? []), ...(assets.references ?? [])],
    }),
  } : undefined;
  const dropSignalForCap = (entry: ContextEntry): void => {
    if (snapshot && entry === snapshot.combined) {
      droppedEntries.push(
        { entry: snapshot.pose, reason: "max_dynamic_entries" },
        { entry: snapshot.assets, reason: "max_dynamic_entries" }
      );
    } else {
      droppedEntries.push({ entry, reason: "max_dynamic_entries" });
    }
  };
  const tryAdmitSignalWithinTokenLimit = (
    entry: ContextEntry,
    tokenLimit: number
  ): void => {
    const tokens = estimateEntryTokens(entry, estimator);
    if (signalTokens + tokens > tokenLimit) {
      if (snapshot && entry === snapshot.combined) {
        const poseTokens = estimateEntryTokens(snapshot.pose, estimator);
        if (signalTokens + poseTokens <= tokenLimit) {
          selectedSignals.push(snapshot.pose);
          seenDynamicIds.add(snapshot.pose.id);
          signalTokens += poseTokens;
          droppedEntries.push({ entry: snapshot.assets, reason: "over_limit" });
          return;
        }
        droppedEntries.push(
          { entry: snapshot.pose, reason: "over_limit" },
          { entry: snapshot.assets, reason: "over_limit" }
        );
      } else {
        droppedEntries.push({ entry, reason: "over_limit" });
      }
      return;
    }
    selectedSignals.push(entry);
    if (snapshot && entry === snapshot.combined) seenDynamicIds.add(snapshot.assets.id);
    seenDynamicIds.add(entry.id);
    signalTokens += tokens;
  };
  const deferredSignals: ContextEntry[] = [];
  const deferredIds = new Set<string>();
  for (const signal of orderedSignals) {
    if (isContinuationCall && isTurnStartOnlySignal(signal.id)) continue;
    const startedExecutionId = /^continuation:started:(.+):[^:]+$/.exec(signal.id)?.[1];
    if (startedExecutionId !== undefined && terminalExecutionIds.has(startedExecutionId)) continue;
    if (snapshot && signal === assets) continue;
    const entry = snapshot && signal === pose
      ? snapshot.combined
      : signalEntry(signal, isContinuationCall);
    if (seenDynamicIds.has(entry.id) || deferredIds.has(entry.id)) {
      droppedEntries.push({ entry, reason: "duplicate" });
      continue;
    }
    if (selectedSignals.length >= optionalSignalCap) {
      dropSignalForCap(entry);
      continue;
    }
    if (
      (signal.kind === "observation" || signal.kind === "external") &&
      selectedSignals.length >= ambientSignalCap
    ) {
      deferredSignals.push(entry);
      deferredIds.add(entry.id);
      if (snapshot && entry === snapshot.combined) deferredIds.add(snapshot.assets.id);
      continue;
    }
    tryAdmitSignalWithinTokenLimit(entry, optionalTailLimit);
  }

  // Retrieval fits the remaining tail share; it is never allowed to evict
  // history. Entries that do not fit are reported as dropped.
  const retrievedLimit = Math.max(0, optionalTailLimit - signalTokens);
  const retrieved = sortRetrieved(retrievedEntries);
  const selectedRetrieved: ContextEntry[] = [];
  let retrievedTokens = 0;
  let retrievedCount = 0;
  for (const entry of retrieved) {
    if (seenDynamicIds.has(entry.id)) {
      droppedEntries.push({ entry, reason: "duplicate" });
      continue;
    }
    const tokens = estimateEntryTokens(entry, estimator);
    if (retrievedCount >= profile.maxDynamicEntries - selectedSignals.length) {
      droppedEntries.push({ entry, reason: "max_dynamic_entries" });
      continue;
    }
    if (retrievedTokens + tokens > retrievedLimit) {
      droppedEntries.push({ entry, reason: "over_limit" });
      continue;
    }
    selectedRetrieved.push({ ...entry, origin: "retrieval" });
    seenDynamicIds.add(entry.id);
    retrievedTokens += tokens;
    retrievedCount += 1;
  }

  if (deferredSignals.length > 0) {
    const totalSignalCap = Math.max(0, optionalSignalCap - retrievedCount);
    const remainingSignalTokenLimit = Math.max(0, optionalTailLimit - retrievedTokens);
    for (const entry of deferredSignals) {
      if (seenDynamicIds.has(entry.id)) {
        droppedEntries.push({ entry, reason: "duplicate" });
        continue;
      }
      if (selectedSignals.length >= totalSignalCap) {
        dropSignalForCap(entry);
        continue;
      }
      tryAdmitSignalWithinTokenLimit(entry, remainingSignalTokenLimit);
    }
  }

  if (snapshot) {
    // The combined snapshot was admitted as one logical observation, so
    // splitting it admits no new signal and displaces no other signal or
    // retrieved fact. Split whenever the token budget allows, even when the
    // entry cap is already full: merging inventory back into the volatile
    // state snapshot would otherwise force it to re-enter the volatile tail.
    const index = selectedSignals.indexOf(snapshot.combined);
    if (index >= 0) {
      const extra = estimateEntryTokens(snapshot.pose, estimator) + estimateEntryTokens(snapshot.assets, estimator)
        - estimateEntryTokens(snapshot.combined, estimator);
      if (signalTokens + retrievedTokens + extra <= optionalTailLimit) {
        selectedSignals.splice(index, 1, snapshot.pose, snapshot.assets);
      }
    }
  }

  const pinnedCount = pinnedGroups.reduce(
    (total, group) => total + group.messages.length,
    0
  );
  const optionalCountLimit = Math.max(
    0,
    profile.maxHistoryMessages - pinnedCount
  );
  const optionalRetainLimit = Math.max(
    0,
    (profile.historyRetainMessages ?? profile.maxHistoryMessages) -
      pinnedCount
  );
  const pinnedIds = new Set(pinnedGroups.map((group) => group.id));
  const droppedGroups = new Map<string, ContextHistoryTrimReasonKind>();
  const candidates: ContextMessageGroup[] = [];
  let candidateCount = 0;
  let countStopped = false;

  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (pinnedIds.has(group.id)) {
      continue;
    }
    if (!group.complete) {
      // An incomplete group is a hard window boundary; do not select older
      // history across a gap that cannot be represented as complete history.
      droppedGroups.set(group.id, "incomplete");
      countStopped = true;
      continue;
    }
    if (countStopped) {
      droppedGroups.set(group.id, "max_history");
      continue;
    }
    candidates.push(group);
    candidateCount += group.messages.length;
  }

  // Hysteresis: below the high watermark keep everything; above it, trim
  // once to the low watermark so the window start moves in blocks.
  const countLimit =
    candidateCount > optionalCountLimit
      ? optionalRetainLimit
      : optionalCountLimit;
  const optionalGroups: ContextMessageGroup[] = [];
  let optionalCount = 0;
  let limitStopped = false;
  for (const group of candidates) {
    if (
      limitStopped ||
      optionalCount + group.messages.length > countLimit
    ) {
      // Keep the optional history window contiguous: once a group does not
      // fit, older groups are not allowed to leapfrog it.
      limitStopped = true;
      droppedGroups.set(group.id, "max_history");
      continue;
    }
    optionalGroups.push(group);
    optionalCount += group.messages.length;
  }

  // Reserve the tail's full share for history budgeting. The actual tail may
  // use less, but the history trim point then depends only on the profile and
  // transcript, never on retrieval size.
  const historyPool = Math.max(
    0,
    remainingAfterMandatory - optionalTailLimit
  );
  const lowHistoryPool = Math.floor(
    historyPool * HISTORY_RETAIN_TOKEN_RATIO
  );

  // Resume from the previous token boundary when it is still inside the
  // count window. Older groups stay dropped until the retained set exceeds
  // the high watermark again.
  const previousStartIndex =
    request.previousHistoryStartGroupId === undefined
      ? -1
      : optionalGroups.findIndex(
          (group) => group.id === request.previousHistoryStartGroupId
        );
  // A missing or stale boundary (restart, compaction, count-window move)
  // falls back to the full count-limited window.
  const boundaryIndex =
    previousStartIndex < 0
      ? optionalGroups.length - 1
      : previousStartIndex;
  let selectedOptional =
    boundaryIndex < 0 ? [] : optionalGroups.slice(0, boundaryIndex + 1);
  let historyTokens = selectedOptional.reduce(
    (total, group) => total + group.tokenCount,
    0
  );
  for (
    let index = boundaryIndex + 1;
    index < optionalGroups.length;
    index += 1
  ) {
    droppedGroups.set(optionalGroups[index].id, "over_limit");
  }

  const trimOldest = (reason: ContextHistoryTrimReasonKind): void => {
    // selectedOptional is newest-first; the oldest selected group is last.
    const candidate = selectedOptional[selectedOptional.length - 1]!;
    selectedOptional = selectedOptional.slice(0, -1);
    historyTokens -= candidate.tokenCount;
    droppedGroups.set(candidate.id, reason);
  };

  // Token hysteresis: trim to the low watermark only after the retained
  // window exceeds the high watermark. Retrieval never participates here.
  if (historyTokens > historyPool) {
    while (historyTokens > lowHistoryPool && selectedOptional.length > 0) {
      trimOldest("over_limit");
    }
  }

  const selectedOptionalIds = new Set(
    selectedOptional.map((group) => group.id)
  );
  const historyGroups = groups.filter(
    (group) => pinnedIds.has(group.id) || selectedOptionalIds.has(group.id)
  );
  const history = historyGroups.flatMap((group) => group.messages);
  const selectedGroupIds = historyGroups.map((group) => group.id);

  let effectiveTrigger = derivedTrigger;
  if (
    !isContinuationCall &&
    derivedTrigger !== undefined &&
    wakeupPayload !== undefined
  ) {
    const historyRefs = new Set<string>();
    for (const message of history) {
      const refs = message.metadata?.contextRefs;
      if (Array.isArray(refs)) {
        for (const ref of refs) {
          if (typeof ref === "string") {
            historyRefs.add(ref);
          }
        }
      }
    }
    if (
      trigger.type === "game_event" &&
      wakeupPayload.eventIds.every((id) => historyRefs.has(id))
    ) {
      const compactTrigger: ContextEntry = {
        ...derivedTrigger,
        content: `Game event: ${trigger.event}\nDetails: in history.`,
      };
      if (
        estimateEntryTokens(compactTrigger, estimator) <
        estimateEntryTokens(derivedTrigger, estimator)
      ) {
        effectiveTrigger = compactTrigger;
      }
    }
  }

  const dynamicEntries = [
    ...focusDynamic,
    ...(effectiveTrigger === undefined ? [] : [effectiveTrigger]),
    ...selectedSignals,
    ...selectedRetrieved,
  ];
  const dynamicTokens =
    dynamicEntries.reduce(
      (total, entry) => total + estimateEntryTokens(entry, estimator),
      0
    ) + thinkingGuidanceTokens;
  const totalHistoryTokens = historyTokens + pinnedTokens;
  if (fixedTokens + dynamicTokens + totalHistoryTokens > budget) {
    throw budgetExhausted(
      "selected context exceeds the input budget",
      { budget, fixedTokens, dynamicTokens, historyTokens: totalHistoryTokens }
    );
  }

  return {
    history,
    dynamicEntries,
    droppedEntries,
    trimmedMessageIds: groups
      .filter(
        (group) =>
          !pinnedIds.has(group.id) && !selectedOptionalIds.has(group.id)
      )
      .flatMap((group) => group.messages.map((message) => message.id)),
    selectedGroupIds,
    ...(selectedOptional.length === 0
      ? {}
      : {
          historyStartGroupId:
            selectedOptional[selectedOptional.length - 1]!.id,
        }),
    droppedGroups: [...droppedGroups.entries()].map(
      ([groupId, reason]) => ({ groupId, reason })
    ),
    dynamicTokens,
    historyTokens: totalHistoryTokens,
  };
}

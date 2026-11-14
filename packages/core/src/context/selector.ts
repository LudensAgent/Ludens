import {
  isMessageRole,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludens/core/protocol/guards.ts";
import type { MindTrigger } from "@ludens/core/session/types.ts";
import { ContextError } from "@ludens/core/context/errors.ts";
import type {
  ContextEntry,
  ContextExternalExecutionFact,
  ContextFocus,
  ContextMessageGroup,
  ContextSelectionDropReason,
  ContextSelectionRequest,
  ContextSelectionResult,
  ContextSignal,
  TokenEstimator,
} from "@ludens/core/context/types.ts";
import {
  parseContextEntry,
  parseContextSignal,
} from "@ludens/core/context/validation.ts";

const FRESHNESS_RANK = {
  current: 3,
  recent: 2,
  historical: 1,
  unknown: 0,
} as const;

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

function validateFocus(focus: unknown): asserts focus is ContextFocus {
  if (!isRecord(focus)) {
    throw invalidRequest("selection focus must be an object");
  }
  if (focus.goal !== undefined) {
    if (
      !isRecord(focus.goal) ||
      !isNonEmptyString(focus.goal.id) ||
      !isNonEmptyString(focus.goal.description)
    ) {
      throw invalidRequest("selection focus.goal is invalid");
    }
    if (
      focus.goal.status !== undefined &&
      typeof focus.goal.status !== "string"
    ) {
      throw invalidRequest("selection focus.goal.status is invalid");
    }
    if (
      focus.goal.constraints !== undefined &&
      !isStringArray(focus.goal.constraints)
    ) {
      throw invalidRequest("selection focus.goal.constraints is invalid");
    }
  }
  if (
    focus.stateSummary !== undefined &&
    typeof focus.stateSummary !== "string"
  ) {
    throw invalidRequest("selection focus.stateSummary is invalid");
  }
  for (const field of ["activeTaskIds", "activeExternalExecutionIds"] as const) {
    const value = focus[field];
    if (value === undefined) {
      continue;
    }
    if (!Array.isArray(value) || value.some((id) => !isNonEmptyString(id))) {
      throw invalidRequest(`selection focus.${field} is invalid`);
    }
  }
  if (focus.importantDecisions !== undefined) {
    if (!Array.isArray(focus.importantDecisions)) {
      throw invalidRequest("selection focus.importantDecisions is invalid");
    }
    for (const decision of focus.importantDecisions) {
      if (
        !isRecord(decision) ||
        !isNonEmptyString(decision.id) ||
        !isNonEmptyString(decision.summary)
      ) {
        throw invalidRequest("selection focus has an invalid decision");
      }
      if (
        decision.references !== undefined &&
        !isStringArray(decision.references)
      ) {
        throw invalidRequest("selection focus has invalid decision references");
      }
    }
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
  validateFocus(request.focus);
  validateTrigger(request.trigger);
}

function budgetExhausted(
  message: string,
  details: Record<string, unknown>
): ContextError {
  return new ContextError("budget_exhausted", message, { details });
}

function entryTokens(entry: ContextEntry, estimator: TokenEstimator): number {
  let tokens = estimator.estimateText(entry.content);
  if (entry.title !== undefined) {
    tokens += estimator.estimateText(entry.title);
  }
  if (entry.references !== undefined && entry.references.length > 0) {
    tokens += estimator.estimateText(entry.references.join(" "));
  }
  if (entry.metadata !== undefined) {
    tokens += estimator.estimateText(JSON.stringify(entry.metadata));
  }
  if (!Number.isFinite(tokens) || tokens < 0) {
    throw invalidRequest("token estimator returned an invalid value");
  }
  return tokens;
}

function runtimeEntry(
  entry: Omit<ContextEntry, "provenance" | "freshness"> & {
    provenance?: ContextEntry["provenance"];
    freshness?: ContextEntry["freshness"];
  }
): ContextEntry {
  return {
    ...entry,
    provenance: entry.provenance ?? "source",
    freshness: entry.freshness ?? "current",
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
      })
    );
  }

  if (focus.stateSummary !== undefined) {
    entries.push(
      runtimeEntry({
        id: "state:summary",
        type: "state",
        source: "runtime",
        title: "Current state",
        content: focus.stateSummary,
        createdAt: now,
        importance: 2,
      })
    );
  }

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
      })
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
      })
    );
  }

  for (const execution of executions) {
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
      })
    );
  }

  return entries;
}

function triggerEntry(
  trigger: MindTrigger,
  now: number
): ContextEntry | undefined {
  switch (trigger.type) {
    case "user_input":
      return undefined;
    case "game_event":
      return runtimeEntry({
        id: "trigger:event",
        type: "event",
        source: "event",
        title: "Game event",
        content: [
          `Game event: ${trigger.event}`,
          "Payload omitted: unknown payloads are not serialized into context.",
        ].join("\n"),
        createdAt: now,
        importance: 2,
      });
    case "execution_completed":
    case "execution_failed": {
      const reference = `execution:${trigger.externalExecutionId}`;
      const completed = trigger.type === "execution_completed";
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
      });
    }
    case "scheduled":
      return runtimeEntry({
        id: "trigger:scheduled",
        type: "event",
        source: "runtime",
        title: "Scheduled trigger",
        content: `Scheduled trigger: ${trigger.reason}`,
        createdAt: now,
        importance: 1,
      });
  }
}

const SIGNAL_TYPES: Record<ContextSignal["kind"], ContextEntry["type"]> = {
  event: "event",
  observation: "observation",
  execution: "execution",
};

const SIGNAL_SOURCES: Record<ContextSignal["kind"], ContextEntry["source"]> = {
  event: "event",
  observation: "runtime",
  execution: "execution",
};

function signalEntry(signal: ContextSignal): ContextEntry {
  const type = SIGNAL_TYPES[signal.kind];
  const source = SIGNAL_SOURCES[signal.kind];
  return runtimeEntry({
    id: `signal:${signal.id}`,
    type,
    source,
    sourceId: signal.id,
    title: `Signal (${signal.kind})`,
    content:
      signal.source === undefined
        ? `Signal [${signal.kind}]: ${signal.summary}`
        : `Signal [${signal.kind}, ${signal.source}]: ${signal.summary}`,
    createdAt: signal.createdAt,
    importance: 2,
    ...(signal.references === undefined
      ? {}
      : { references: [...signal.references] }),
  });
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortSignals(signals: ContextSignal[]): ContextSignal[] {
  return [...signals].sort(
    (a, b) => b.createdAt - a.createdAt || compareIds(a.id, b.id)
  );
}

function sortRetrieved(entries: ContextEntry[]): ContextEntry[] {
  return [...entries].sort(
    (a, b) =>
      (b.importance ?? 1) - (a.importance ?? 1) ||
      FRESHNESS_RANK[b.freshness] - FRESHNESS_RANK[a.freshness] ||
      b.createdAt - a.createdAt ||
      compareIds(a.id, b.id)
  );
}


/**
 * Selects context within a hard input budget.
 *
 * Mandatory focus and trigger-derived facts are protected, as is the pinned
 * current turn. Signals are optional and capped. History is selected by
 * complete message groups only; retrieved entries may displace older optional
 * history but never mandatory content.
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
  const derivedTrigger = triggerEntry(trigger, now);
  const requiredDynamic = [
    ...focusDynamic,
    ...(derivedTrigger === undefined ? [] : [derivedTrigger]),
  ];
  const requiredTokens = requiredDynamic.reduce(
    (total, entry) => total + entryTokens(entry, estimator),
    0
  );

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

  const optionalSignalCap = profile.maxDynamicEntries;
  const droppedEntries: Array<{
    entry: ContextEntry;
    reason: ContextSelectionDropReason;
  }> = [];
  const selectedSignals: ContextEntry[] = [];
  const seenDynamicIds = new Set(requiredDynamic.map((entry) => entry.id));
  let signalTokens = 0;
  for (const signal of sortSignals(signals)) {
    const entry = signalEntry(signal);
    if (seenDynamicIds.has(entry.id)) {
      droppedEntries.push({ entry, reason: "duplicate" });
      continue;
    }
    const tokens = entryTokens(entry, estimator);
    if (selectedSignals.length >= optionalSignalCap) {
      droppedEntries.push({ entry, reason: "max_dynamic_entries" });
      continue;
    }
    if (signalTokens + tokens > remainingAfterMandatory) {
      droppedEntries.push({ entry, reason: "over_limit" });
      continue;
    }
    selectedSignals.push(entry);
    seenDynamicIds.add(entry.id);
    signalTokens += tokens;
  }

  const pinnedCount = pinnedGroups.reduce(
    (total, group) => total + group.messages.length,
    0
  );
  const optionalCountLimit = Math.max(
    0,
    profile.maxHistoryMessages - pinnedCount
  );
  const pinnedIds = new Set(pinnedGroups.map((group) => group.id));
  const optionalGroups: ContextMessageGroup[] = [];
  const droppedGroups = new Map<string, ContextSelectionDropReason>();
  let optionalCount = 0;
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
    if (
      countStopped ||
      optionalCount + group.messages.length > optionalCountLimit
    ) {
      // Keep the optional history window contiguous: once a group does not
      // fit, older groups are not allowed to leapfrog it.
      countStopped = true;
      droppedGroups.set(group.id, "max_history");
      continue;
    }
    optionalGroups.push(group);
    optionalCount += group.messages.length;
  }

  const historyPool = remainingAfterMandatory - signalTokens;
  let selectedOptional = [...optionalGroups];
  let historyTokens = selectedOptional.reduce(
    (total, group) => total + group.tokenCount,
    0
  );

  const trimOldest = (reason: ContextSelectionDropReason): void => {
    // selectedOptional is newest-first; the oldest selected group is last.
    const candidate = selectedOptional[selectedOptional.length - 1]!;
    selectedOptional = selectedOptional.slice(0, -1);
    historyTokens -= candidate.tokenCount;
    droppedGroups.set(candidate.id, reason);
  };

  // Drop history that cannot fit even before retrieval is considered.
  while (historyTokens > historyPool && selectedOptional.length > 0) {
    trimOldest("over_limit");
  }

  const retrieved = sortRetrieved(retrievedEntries);
  const selectedRetrieved: ContextEntry[] = [];
  let retrievedTokens = 0;
  let retrievedCount = 0;

  for (const entry of retrieved) {
    if (seenDynamicIds.has(entry.id)) {
      droppedEntries.push({ entry, reason: "duplicate" });
      continue;
    }
    const tokens = entryTokens(entry, estimator);
    if (retrievedCount >= profile.maxDynamicEntries - selectedSignals.length) {
      droppedEntries.push({ entry, reason: "max_dynamic_entries" });
      continue;
    }
    if (historyTokens + retrievedTokens + tokens <= historyPool) {
      selectedRetrieved.push(entry);
      seenDynamicIds.add(entry.id);
      retrievedTokens += tokens;
      retrievedCount += 1;
      continue;
    }

    // Retrieved entries may displace older optional history, never the newest
    // selected history group (priority #5 over #6).
    const deficit = historyTokens + retrievedTokens + tokens - historyPool;
    let reclaimable = 0;
    for (
      let index = selectedOptional.length - 1;
      index >= 1 && reclaimable < deficit;
      index -= 1
    ) {
      reclaimable += selectedOptional[index].tokenCount;
    }
    if (reclaimable < deficit) {
      droppedEntries.push({ entry, reason: "over_limit" });
      continue;
    }
    while (
      historyTokens + retrievedTokens + tokens > historyPool &&
      selectedOptional.length > 1
    ) {
      trimOldest("retrieved_priority");
    }
    selectedRetrieved.push(entry);
    seenDynamicIds.add(entry.id);
    retrievedTokens += tokens;
    retrievedCount += 1;
  }

  const selectedOptionalIds = new Set(
    selectedOptional.map((group) => group.id)
  );
  const historyGroups = groups.filter(
    (group) => pinnedIds.has(group.id) || selectedOptionalIds.has(group.id)
  );
  const history = historyGroups.flatMap((group) => group.messages);
  const selectedGroupIds = historyGroups.map((group) => group.id);

  const dynamicEntries = [
    ...requiredDynamic,
    ...selectedSignals,
    ...selectedRetrieved,
  ];
  const dynamicTokens = dynamicEntries.reduce(
    (total, entry) => total + entryTokens(entry, estimator),
    0
  );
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
    droppedGroups: [...droppedGroups.entries()].map(
      ([groupId, reason]) => ({ groupId, reason })
    ),
    dynamicTokens,
    historyTokens: totalHistoryTokens,
  };
}

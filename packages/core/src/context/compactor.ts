import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isAbortSignal,
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { isSummaryMessage } from "@ludensagent/core/protocol/message.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  ActiveContextItem,
  ActiveContextSnapshot,
  CheckpointDraft,
  ExecutionRef,
  MindSession,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";
import { isCancelled } from "@ludensagent/core/context/abort.ts";
import { ContextError, isContextError } from "@ludensagent/core/context/errors.ts";
import {
  groupMessages,
  type ContextGroupingEntry,
} from "@ludensagent/core/context/groups.ts";
import { validateContextFocus } from "@ludensagent/core/context/validation.ts";
import type {
  CompactionRequest,
  CompactionResult,
  ContextCompactionTrace,
  ContextExternalExecutionFact,
  ContextFocus,
  ContextMessageGroup,
  ContextSummaryGenerator,
  DocumentReference,
  SequenceCoverage,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";

export interface ContextCompactorDeps {
  sessions: SessionManager;
  tokenEstimator: TokenEstimator;
  summaryGenerator: ContextSummaryGenerator;
  clock?: () => number;
  generateMessageId: (prefix: "sum") => string;
}

export interface ContextCompactor {
  compact(
    input: CompactionRequest,
    signal?: AbortSignal
  ): Promise<CompactionResult>;
}


function invalidRequest(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

function compactionFailed(
  message: string,
  details?: Record<string, unknown>
): ContextError {
  return new ContextError("compaction_failed", message, { details });
}

function summaryFailed(message: string): ContextError {
  return new ContextError("summary_failed", message);
}

function validateRequest(input: unknown): CompactionRequest {
  if (!isRecord(input)) {
    throw invalidRequest("compaction request must be an object");
  }
  if (!isNonEmptyString(input.sessionId)) {
    throw invalidRequest("compaction request.sessionId is invalid");
  }
  if (
    input.reason !== "budget" &&
    input.reason !== "maintenance" &&
    input.reason !== "manual"
  ) {
    throw invalidRequest("compaction request.reason is invalid");
  }
  if (!isPositiveInteger(input.targetTokens)) {
    throw invalidRequest("compaction request.targetTokens is invalid");
  }
  if (
    input.turnId !== undefined &&
    !isNonEmptyString(input.turnId)
  ) {
    throw invalidRequest("compaction request.turnId is invalid");
  }
  validateContextFocus(input.focus);
  return input as unknown as CompactionRequest;
}

function mergeExecutions(
  openRefs: ExecutionRef[],
  focus: ContextFocus
): ContextExternalExecutionFact[] {
  const facts: ContextExternalExecutionFact[] = [];
  const seen = new Set<string>();
  for (const reference of openRefs) {
    seen.add(reference.externalExecutionId);
    facts.push({
      externalExecutionId: reference.externalExecutionId,
      status: reference.status,
      capability: reference.capability,
    });
  }
  for (const externalExecutionId of focus.activeExternalExecutionIds ?? []) {
    if (seen.has(externalExecutionId)) {
      continue;
    }
    seen.add(externalExecutionId);
    facts.push({ externalExecutionId, status: "unknown" });
  }
  return facts;
}

function checkpointReason(
  reason: CompactionRequest["reason"]
): CheckpointDraft["reason"] {
  return reason === "manual" ? "manual" : "compaction";
}

function protectedStart(
  groups: ContextMessageGroup[],
  openExecutionIds: ReadonlySet<string>,
  currentTurnId: string | undefined
): number {
  let start = groups.length;
  if (currentTurnId !== undefined) {
    const turnIndex = groups.findIndex((group) =>
      group.messages.some(
        (message) => message.metadata?.turnId === currentTurnId
      )
    );
    if (turnIndex >= 0) {
      start = Math.min(start, turnIndex);
    }
  }
  for (const [index, group] of groups.entries()) {
    if (!group.complete) {
      start = Math.min(start, index);
    }
    if (
      group.messages.some((message) => {
        if (message.role !== "tool") {
          return false;
        }
        const executionId = message.metadata?.externalExecutionId;
        return executionId !== undefined && openExecutionIds.has(executionId);
      })
    ) {
      start = Math.min(start, index);
    }
  }
  let lastUserIndex = -1;
  for (const [index, group] of groups.entries()) {
    if (group.messages.some((message) => message.role === "user")) {
      lastUserIndex = index;
    }
  }
  if (lastUserIndex >= 0) {
    start = Math.min(start, lastUserIndex);
  } else if (groups.length > 0) {
    start = Math.min(start, groups.length - 1);
  }
  return start;
}

function sequenceMap(
  active: ActiveContextSnapshot,
  tail: TranscriptEntry[]
): Map<string, number> {
  const sequences = new Map<string, number>();
  for (const item of active.items) {
    if (item.transcriptSequence !== undefined) {
      sequences.set(item.message.id, item.transcriptSequence);
    }
  }
  for (const entry of tail) {
    sequences.set(entry.message.id, entry.sequence);
  }
  return sequences;
}

function summarizeCoverage(
  removedGroups: ContextMessageGroup[],
  sequences: ReadonlyMap<string, number>
): SequenceCoverage | undefined {
  const ranges: SequenceCoverage[] = [];
  for (const group of removedGroups) {
    for (const message of group.messages) {
      if (isSummaryMessage(message)) {
        const coverage = group.coversSequences;
        if (coverage === undefined) {
          return undefined;
        }
        ranges.push(coverage);
        continue;
      }
      const sequence = sequences.get(message.id);
      if (sequence === undefined) {
        return undefined;
      }
      ranges.push({ fromSequence: sequence, toSequence: sequence });
    }
  }
  ranges.sort((a, b) => a.fromSequence - b.fromSequence);
  const merged: SequenceCoverage[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous === undefined) {
      merged.push({ ...range });
      continue;
    }
    if (range.fromSequence > previous.toSequence + 1) {
      // A gap would make the summary claim messages it did not remove.
      return undefined;
    }
    previous.toSequence = Math.max(previous.toSequence, range.toSequence);
  }
  return merged[0];
}

function retainedItems(
  groups: ContextMessageGroup[],
  sequences: ReadonlyMap<string, number>
): ActiveContextItem[] | undefined {
  const items: ActiveContextItem[] = [];
  for (const group of groups) {
    for (const message of group.messages) {
      if (isSummaryMessage(message)) {
        return undefined;
      }
      const transcriptSequence = sequences.get(message.id);
      if (transcriptSequence === undefined) {
        return undefined;
      }
      items.push({ message, transcriptSequence });
    }
  }
  return items;
}

function missingRequiredReferences(
  preserved: ReadonlySet<string>,
  focus: ContextFocus,
  executions: ContextExternalExecutionFact[],
  documentRefs: DocumentReference[]
): string[] {
  const required = new Set<string>();
  const goal = focus.goal;
  if (goal !== undefined) {
    required.add(`goal:${goal.id}`);
    (goal.constraints ?? []).forEach((_, index) => {
      required.add(`constraint:${goal.id}:${index}`);
    });
  }
  for (const execution of executions) {
    required.add(`execution:${execution.externalExecutionId}`);
  }
  for (const decision of focus.importantDecisions ?? []) {
    required.add(`decision:${decision.id}`);
  }
  for (const reference of documentRefs) {
    required.add(`document:${reference.id}`);
  }
  return [...required].filter((reference) => !preserved.has(reference));
}

/**
 * Builds a deterministic summary and saves a Checkpoint. The transcript is
 * never rewritten; only the Active Context snapshot changes.
 *
 * Prune and Extract are materialized as the safe-cut prefix removal and the
 * summary generator's quoted, token-truncated evidence. Transcript messages
 * carry no expiry/supersession metadata and P1 guarantees unique ids, so the
 * only deterministic transcript prune is the contiguous safe cut; candidate
 * Entry pruning belongs to T5/T9. A single summary requires contiguous
 * coverage: if an oversized group would force non-contiguous removal, this
 * compactor fails instead of claiming sequences it did not remove.
 */
export function createContextCompactor(
  deps: ContextCompactorDeps
): ContextCompactor {
  const clock = deps.clock ?? (() => Date.now());

  return {
    async compact(
      rawInput: CompactionRequest,
      signal?: AbortSignal
    ): Promise<CompactionResult> {
      const input = validateRequest(rawInput);
      if (signal !== undefined && !isAbortSignal(signal)) {
        throw invalidRequest("signal must be an AbortSignal");
      }
      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "compaction was cancelled");
      }
      const startedAt = clock();

      const sessionId = input.sessionId;
      let session: MindSession | null;
      let active: ActiveContextSnapshot;
      let tail: TranscriptEntry[];
      let openRefs: ExecutionRef[];
      try {
        session = await deps.sessions.get(sessionId);
        if (session === null) {
          throw new ContextError(
            "session_unavailable",
            `session ${sessionId} does not exist`
          );
        }
        active = await deps.sessions.getActiveContext(sessionId);
        tail = await deps.sessions.getTranscriptEntries(sessionId, {
          fromSequence: active.transcriptAnchor + 1,
        });
        openRefs = await deps.sessions.listOpenExecutionRefs(sessionId);
      } catch (error) {
        if (isContextError(error)) {
          throw error;
        }
        throw new ContextError(
          "session_unavailable",
          `session ${sessionId} context is unavailable: ${errorMessage(error)}`,
          { cause: error }
        );
      }

      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "compaction was cancelled");
      }

      const groupingEntries: ContextGroupingEntry[] = [
        ...active.items.map((item) => ({
          message: item.message,
          ...(item.transcriptSequence === undefined
            ? {}
            : { transcriptSequence: item.transcriptSequence }),
          ...(item.coversSequences === undefined
            ? {}
            : { coversSequences: item.coversSequences }),
        })),
        ...tail.map((entry) => ({
          message: entry.message,
          transcriptSequence: entry.sequence,
        })),
      ];
      const groups = groupMessages({
        entries: groupingEntries,
        estimator: deps.tokenEstimator,
      });
      if (groups.length === 0) {
        throw compactionFailed("there are no messages to compact");
      }

      const sequences = sequenceMap(active, tail);
      const openExecutionIds = new Set(
        openRefs.map((reference) => reference.externalExecutionId)
      );
      const firstProtected = protectedStart(
        groups,
        openExecutionIds,
        input.turnId
      );
      if (firstProtected <= 0) {
        throw compactionFailed("there are no safely removable messages");
      }

      const executions = mergeExecutions(openRefs, input.focus);
      let previousReferences: string[] = [];
      if (active.checkpointId !== undefined) {
        try {
          const previousCheckpoint = await deps.sessions.getCheckpoint(
            sessionId,
            active.checkpointId
          );
          previousReferences =
            previousCheckpoint?.preservedReferences ?? [];
        } catch (error) {
          throw new ContextError(
            "session_unavailable",
            `checkpoint ${active.checkpointId} is unavailable: ${errorMessage(error)}`,
            { cause: error }
          );
        }
      }
      const tokensBefore = groups.reduce(
        (total, group) => total + group.tokenCount,
        0
      );
      if (tokensBefore <= input.targetTokens) {
        throw compactionFailed(
          "active context is already within the target budget"
        );
      }

      let selected:
        | {
            removedGroups: ContextMessageGroup[];
            retainedGroups: ContextMessageGroup[];
            items: ActiveContextItem[];
            coverage: SequenceCoverage;
            summaryMessage: MindMessage;
            summaryReferences: string[];
            tokensAfter: number;
          }
        | undefined;
      let lastGeneratorError: ContextError | undefined;

      for (let removeCount = 1; removeCount <= firstProtected; removeCount += 1) {
        if (isCancelled(signal)) {
          throw new ContextError("cancelled", "compaction was cancelled");
        }
        const removedGroups = groups.slice(0, removeCount);
        const retainedGroups = groups.slice(removeCount);
        const retainedTokens = retainedGroups.reduce(
          (total, group) => total + group.tokenCount,
          0
        );
        const summaryReserve = deps.tokenEstimator.estimateMessage({
          id: "sum_reserve",
          role: "assistant",
          content: "",
          createdAt: 0,
        });
        const summaryTarget =
          input.targetTokens - retainedTokens - summaryReserve;
        if (summaryTarget <= 0) {
          continue;
        }
        const coverage = summarizeCoverage(removedGroups, sequences);
        if (coverage === undefined) {
          continue;
        }
        const items = retainedItems(retainedGroups, sequences);
        if (items === undefined) {
          continue;
        }

        const removedMessages = removedGroups.flatMap(
          (group) => group.messages
        );
        const previousSummaries = removedGroups.flatMap((group) =>
          group.messages
            .filter((message) => isSummaryMessage(message))
            .map((message) => ({
              messageId: message.id,
              content: message.content ?? "",
              covers: group.coversSequences ?? coverage,
            }))
        );
        const removedOrdinary = removedMessages.filter(
          (message) => !isSummaryMessage(message)
        );

        let draft;
        try {
          draft = await deps.summaryGenerator.generate(
            {
              sessionId,
              reason: input.reason,
              focus: input.focus,
              activeExecutions: executions,
              preservedReferences: previousReferences,
              documentRefs: active.documentRefs,
              previousSummaries,
              removedMessages: removedOrdinary,
              retainedMessages: retainedGroups.flatMap(
                (group) => group.messages
              ),
              covers: coverage,
              targetTokens: summaryTarget,
            },
            signal
          );
        } catch (error) {
          if (isContextError(error) && error.code === "cancelled") {
            throw error;
          }
          if (isContextError(error)) {
            if (
              !(
                error.code === "summary_failed" &&
                error.details?.reason === "mandatory_too_large"
              )
            ) {
              lastGeneratorError = error;
            }
          } else {
            lastGeneratorError = new ContextError(
              "summary_failed",
              errorMessage(error),
              { cause: error }
            );
          }
          continue;
        }
        if (isCancelled(signal)) {
          throw new ContextError("cancelled", "compaction was cancelled");
        }

        const summaryId = deps.generateMessageId("sum");
        if (!isNonEmptyString(summaryId) || !summaryId.startsWith("sum_")) {
          throw summaryFailed(
            "generateMessageId must return a sum_-prefixed id"
          );
        }
        if (!isNonEmptyString(draft.content)) {
          continue;
        }
        const summaryMessage: MindMessage = {
          id: summaryId,
          role: "assistant",
          content: draft.content,
          createdAt: clock(),
          metadata: {
            sessionId,
            synthetic: true,
            kind: "summary",
            source: "compaction",
            contextRefs: [
              ...removedOrdinary.map((message) => message.id),
              ...draft.preservedReferences,
            ],
          },
        };
        const preserved = new Set(draft.preservedReferences);
        const missing = missingRequiredReferences(
          preserved,
          input.focus,
          executions,
          active.documentRefs
        );
        if (missing.length > 0) {
          throw summaryFailed(
            `summary is missing required references: ${missing.join(", ")}`
          );
        }

        const summaryTokens = deps.tokenEstimator.estimateMessage(summaryMessage);
        const tokensAfter = retainedTokens + summaryTokens;
        if (tokensAfter > input.targetTokens) {
          continue;
        }

        selected = {
          removedGroups,
          retainedGroups,
          items,
          coverage,
          summaryMessage,
          summaryReferences: draft.preservedReferences,
          tokensAfter,
        };
        break;
      }

      if (selected === undefined) {
        if (lastGeneratorError !== undefined) {
          throw lastGeneratorError;
        }
        throw compactionFailed(
          "no safe cut can meet the target budget"
        );
      }
      if (selected.retainedGroups.some((group) => !group.complete)) {
        throw compactionFailed(
          "retained history contains unresolved tool calls"
        );
      }

      const items = selected.items;
      const retainedSequences = items.map(
        (item) => item.transcriptSequence!
      );
      const anchor = Math.max(...retainedSequences);
      const removedMessageIds = selected.removedGroups
        .flatMap((group) => group.messages)
        .filter((message) => !isSummaryMessage(message))
        .map((message) => message.id);

      const draft: CheckpointDraft = {
        reason: checkpointReason(input.reason),
        snapshot: {
          transcriptAnchor: anchor,
          items: [
            {
              message: selected.summaryMessage,
              coversSequences: selected.coverage,
            },
            ...items,
          ],
          documentRefs: active.documentRefs,
          tokenCount: selected.tokensAfter,
          budgetTokens: input.targetTokens,
        },
        removedMessageIds,
        summaryMessageId: selected.summaryMessage.id,
        preservedReferences: selected.summaryReferences,
        tokensBefore,
        tokensAfter: selected.tokensAfter,
      };

      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "compaction was cancelled");
      }

      let checkpoint;
      try {
        checkpoint = await deps.sessions.saveCheckpoint(
          sessionId,
          draft,
          active.version
        );
      } catch (error) {
        if (error instanceof SessionError) {
          if (error.code === "version_conflict") {
            throw new ContextError(
              "checkpoint_conflict",
              error.message,
              { cause: error }
            );
          }
          if (
            error.code === "session_closed" ||
            error.code === "session_not_found" ||
            error.code === "session_not_loaded"
          ) {
            throw new ContextError(
              "session_unavailable",
              error.message,
              { cause: error }
            );
          }
        }
        throw compactionFailed(
          `checkpoint save failed: ${errorMessage(error)}`,
          { cause: errorMessage(error) }
        );
      }

      const builtAt = clock();
      const trace: ContextCompactionTrace = {
        sessionId,
        reason: input.reason,
        activeContextVersion: active.version,
        targetTokens: input.targetTokens,
        removedGroupIds: selected.removedGroups.map((group) => group.id),
        retainedGroupIds: selected.retainedGroups.map((group) => group.id),
        removedMessageIds,
        summaryMessageId: selected.summaryMessage.id,
        tokensBefore,
        tokensAfter: selected.tokensAfter,
        builtAt,
        durationMs: Math.max(0, builtAt - startedAt),
      };

      return {
        checkpointId: checkpoint.id,
        removedMessageIds,
        summaryMessageId: selected.summaryMessage.id,
        preservedReferences: selected.summaryReferences,
        tokensBefore,
        tokensAfter: selected.tokensAfter,
        trace,
      };
    },
  };
}

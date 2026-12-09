import type { TurnId } from "@ludensagent/core/protocol/ids.ts";
import {
  isSummaryMessage,
  type MindMessage,
} from "@ludensagent/core/protocol/message.ts";
import type {
  ActiveContextItem,
  MindTrigger,
} from "@ludensagent/core/session/types.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { messagesForContextSizing } from "@ludensagent/core/context/message-sizing.ts";
import type {
  ContextMessageGroup,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";

/** One ordered item from the Active Context plus post-anchor transcript. */
export type ContextGroupingEntry = ActiveContextItem;

export interface GroupMessagesInput {
  entries: ContextGroupingEntry[];
  estimator: TokenEstimator;

  /** Current turn correlation, when the caller has it. */
  currentTurnId?: TurnId;

  /** Used to identify the current user-input message when turn ids are absent. */
  trigger?: MindTrigger;
}

function invalid(message: string): ContextError {
  return new ContextError("invalid_context", message);
}

/**
 * Builds ordered message groups from Active Context items and post-anchor
 * transcript entries.
 *
 * An assistant message with tool calls forms one group with all of its tool
 * results. A group whose results are not all present is marked incomplete and
 * is never treated as ordinary history by the selector.
 */
export function groupMessages(
  input: GroupMessagesInput
): ContextMessageGroup[] {
  const { entries, estimator } = input;
  const sizingMessages = messagesForContextSizing(entries.map(({ message }) => message));
  const seenMessageIds = new Set<string>();
  const seenToolCallIds = new Set<string>();
  const groups: ContextMessageGroup[] = [];
  let lastSequence: number | undefined;

  const consumeEntry = (entry: ContextGroupingEntry): void => {
    const message = entry.message;
    if (seenMessageIds.has(message.id)) {
      throw invalid(`duplicate message id ${message.id}`);
    }
    seenMessageIds.add(message.id);

    const sequence = entry.transcriptSequence;
    if (sequence === undefined) {
      return;
    }
    if (sequence <= 0) {
      throw invalid(
        `message ${message.id} has a non-positive transcript sequence`
      );
    }
    if (lastSequence !== undefined && sequence <= lastSequence) {
      throw invalid(`message ${message.id} is out of transcript order`);
    }
    lastSequence = sequence;
  };

  let index = 0;
  while (index < entries.length) {
    const firstIndex = index;
    const entry = entries[index];
    const message = entry.message;
    consumeEntry(entry);

    if (isSummaryMessage(message)) {
      groups.push({
        id: `group:summary:${message.id}`,
        messages: [message],
        tokenCount: estimator.estimateMessage(sizingMessages[index]),
        // Relative scale: summaries 2, ordinary conversation 1.
        importance: 2,
        freshness: "historical",
        pinned: false,
        complete: true,
        ...(entry.coversSequences === undefined
          ? {}
          : { coversSequences: entry.coversSequences }),
      });
      index += 1;
      continue;
    }

    if (message.role === "tool") {
      throw invalid(
        `orphan tool result ${message.id} references ${message.toolCallId ?? "no call"}`
      );
    }

    const messages: MindMessage[] = [message];
    const sequences: number[] = [];
    if (entry.transcriptSequence !== undefined) {
      sequences.push(entry.transcriptSequence);
    }
    const calls = message.role === "assistant" ? message.toolCalls ?? [] : [];
    let complete = true;

    if (calls.length > 0) {
      const pending = new Set<string>();
      for (const call of calls) {
        if (seenToolCallIds.has(call.id)) {
          throw invalid(`duplicate tool call id ${call.id}`);
        }
        seenToolCallIds.add(call.id);
        pending.add(call.id);
      }

      let nextIndex = index + 1;
      while (pending.size > 0 && nextIndex < entries.length) {
        const next = entries[nextIndex];
        const nextMessage = next.message;
        if (nextMessage.role !== "tool") {
          break;
        }
        const toolCallId = nextMessage.toolCallId;
        if (toolCallId === undefined) {
          throw invalid(`tool message ${nextMessage.id} has no toolCallId`);
        }
        if (!pending.has(toolCallId)) {
          throw invalid(
            `tool result ${nextMessage.id} references unknown call ${toolCallId}`
          );
        }
        consumeEntry(next);
        pending.delete(toolCallId);
        messages.push(nextMessage);
        if (next.transcriptSequence !== undefined) {
          sequences.push(next.transcriptSequence);
        }
        nextIndex += 1;
      }
      complete = pending.size === 0;
      index = nextIndex - 1;
    }

    groups.push({
      id:
        entry.transcriptSequence === undefined
          ? `group:msg:${message.id}`
          : `group:seq:${entry.transcriptSequence}`,
      messages,
      ...(sequences.length === 0
        ? {}
        : {
            firstSequence: sequences[0],
            lastSequence: sequences[sequences.length - 1],
          }),
      tokenCount: sizingMessages.slice(firstIndex, index + 1).reduce(
        (total, candidate) => total + estimator.estimateMessage(candidate),
        0
      ),
      // Relative scale: summaries 2, ordinary conversation 1.
      importance: 1,
      // Recency is unknown until the selector compares turn correlation.
      freshness: "recent",
      pinned: false,
      complete,
    });
    index += 1;
  }

  return applyPinning(groups, input);
}

function applyPinning(
  groups: ContextMessageGroup[],
  input: GroupMessagesInput
): ContextMessageGroup[] {
  const pinnedIds = new Set<string>();

  if (input.currentTurnId !== undefined) {
    for (const group of groups) {
      if (
        group.messages.some(
          (message) => message.metadata?.turnId === input.currentTurnId
        )
      ) {
        pinnedIds.add(group.id);
      }
    }
  }

  if (input.trigger?.type === "user_input") {
    let lastUserIndex = -1;
    for (const [groupIndex, group] of groups.entries()) {
      if (group.messages.some((message) => message.role === "user")) {
        lastUserIndex = groupIndex;
      }
    }
    if (lastUserIndex >= 0) {
      for (const group of groups.slice(lastUserIndex)) {
        pinnedIds.add(group.id);
      }
    }
  }

  if (pinnedIds.size === 0) {
    return groups;
  }

  return groups.map((group) =>
    pinnedIds.has(group.id)
      ? {
          ...group,
          pinned: true,
          freshness: "current",
        }
      : group
  );
}

import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  ActiveContextSnapshot,
  MindSession,
  TranscriptEntry,
  TranscriptSequence,
  TurnId,
} from "@ludensagent/core/session/types.ts";
import type { SequenceCoverage } from "@ludensagent/core/context/types.ts";

/**
 * Deterministic history window start for block-aligned trimming.
 *
 * Below the high watermark the window starts at the anchor. Above it, the
 * start advances in whole blocks of `high - low` messages, so it moves once
 * per block instead of on every appended message. The result depends only on
 * transcript sequences and the watermarks, never on retrieval or token size.
 */
export function historyWindowStart(input: {
  anchor: TranscriptSequence;
  lastSequence: TranscriptSequence;
  highWatermark: number;
  lowWatermark: number;
}): TranscriptSequence {
  const total = Math.max(0, input.lastSequence - input.anchor);
  const high = input.highWatermark;
  if (total <= high) {
    return input.anchor + 1;
  }
  const low = Math.min(input.lowWatermark, high);
  const stride = high - low;
  if (stride <= 0) {
    // No low watermark: keep the pre-C2 sliding window of the newest `high`
    // messages instead of disabling trimming.
    return input.anchor + (total - high) + 1;
  }
  const steps = Math.ceil((total - high) / stride);
  // `+2` keeps exactly `low` messages after the first crossing (inclusive
  // bounds), then the window grows back toward `high` within the block.
  // Clamp defensively: the window must never start past the last message.
  return Math.min(
    input.lastSequence,
    input.anchor + 2 + stride * steps
  );
}

/**
 * Reads the post-anchor transcript from the deterministic window start.
 *
 * If the window start splits a tool group or omits the current user input,
 * the read expands backwards (never before the anchor) until the group and
 * the current turn are complete. The skipped range is reported as
 * `unreadHistory` instead of pretending those messages do not exist.
 */
export async function readTail(
  sessions: Pick<SessionManager, "getTranscriptEntries">,
  sessionId: string,
  session: MindSession,
  active: ActiveContextSnapshot,
  options: {
    windowStartSequence: TranscriptSequence;
    maxHistoryMessages: number;
    requireUserMessage: boolean;
    currentTurnId?: TurnId;
  }
): Promise<{ entries: TranscriptEntry[]; unreadHistory?: SequenceCoverage }> {
  const floor = active.transcriptAnchor + 1;
  const lastSequence = session.transcriptVersion;
  let fromSequence = Math.max(floor, options.windowStartSequence);
  if (lastSequence < fromSequence) {
    return { entries: [] };
  }

  let entries = await sessions.getTranscriptEntries(sessionId, {
    fromSequence,
    toSequence: lastSequence,
  });
  const expansionSize = Math.max(1, options.maxHistoryMessages);

  while (fromSequence > floor && entries.length > 0) {
    const needsToolCall = entries[0].message.role === "tool";
    const needsUserMessage =
      options.requireUserMessage &&
      !entries.some((entry) => entry.message.role === "user");
    const startsInCurrentTurn =
      options.currentTurnId !== undefined &&
      entries[0].message.metadata?.turnId === options.currentTurnId;
    if (!needsToolCall && !needsUserMessage && !startsInCurrentTurn) {
      break;
    }

    // A split tool group needs only its assistant call, so step back one
    // message at a time. Read a full window when looking for the turn start.
    const step = needsToolCall ? 1 : expansionSize;
    const nextStart = Math.max(floor, fromSequence - step);
    const earlier = await sessions.getTranscriptEntries(sessionId, {
      fromSequence: nextStart,
      toSequence: fromSequence - 1,
    });
    // A non-user turn can also outgrow the window. Load its correlated
    // messages so selection can pin them, without reopening older history.
    let start = 0;
    if (!needsToolCall && !needsUserMessage) {
      start = earlier.length;
      while (
        start > 0 &&
        earlier[start - 1].message.metadata?.turnId === options.currentTurnId
      ) {
        start -= 1;
      }
    }
    const prepend = earlier.slice(start);
    if (prepend.length === 0) {
      break;
    }
    entries = [...prepend, ...entries];
    fromSequence = prepend[0].sequence;
    if (start > 0 && prepend[0].message.role !== "tool") {
      break;
    }
  }

  return {
    entries,
    ...(fromSequence > floor
      ? {
          unreadHistory: {
            fromSequence: floor,
            toSequence: fromSequence - 1,
          },
        }
      : {}),
  };
}

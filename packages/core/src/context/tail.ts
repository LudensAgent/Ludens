import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type {
  ActiveContextSnapshot,
  MindSession,
  TranscriptEntry,
  TranscriptSequence,
} from "@ludens/core/session/types.ts";
import type { SequenceCoverage } from "@ludens/core/context/types.ts";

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

  const needsExpansion = (): boolean =>
    entries.length > 0 &&
    (entries[0].message.role === "tool" ||
      (options.requireUserMessage &&
        !entries.some((entry) => entry.message.role === "user")));

  while (fromSequence > floor && needsExpansion()) {
    // A split tool group needs only its assistant call, so step back one
    // message at a time. A missing user message may need a full window.
    const step =
      entries[0]?.message.role === "tool" ? 1 : expansionSize;
    const nextStart = Math.max(floor, fromSequence - step);
    const earlier = await sessions.getTranscriptEntries(sessionId, {
      fromSequence: nextStart,
      toSequence: fromSequence - 1,
    });
    entries = [...earlier, ...entries];
    fromSequence = nextStart;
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

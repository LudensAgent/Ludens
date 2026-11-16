import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type {
  ActiveContextSnapshot,
  MindSession,
  TranscriptEntry,
} from "@ludens/core/session/types.ts";
import type { SequenceCoverage } from "@ludens/core/context/types.ts";

export async function readTail(
  sessions: Pick<SessionManager, "getTranscriptEntries">,
  sessionId: string,
  session: MindSession,
  active: ActiveContextSnapshot,
  maxHistoryMessages: number,
  requireUserMessage: boolean
): Promise<{ entries: TranscriptEntry[]; unreadHistory?: SequenceCoverage }> {
  if (active.version > 0 || active.items.length > 0) {
    return {
      entries: await sessions.getTranscriptEntries(sessionId, {
        fromSequence: active.transcriptAnchor + 1,
      }),
    };
  }

  const lastSequence = session.transcriptVersion;
  if (lastSequence === 0) {
    return { entries: [] };
  }
  const windowSize = Math.max(1, maxHistoryMessages);
  let fromSequence = Math.max(1, lastSequence - windowSize + 1);
  let entries = await sessions.getTranscriptEntries(sessionId, {
    fromSequence,
    toSequence: lastSequence,
  });

  const needsExpansion = (): boolean =>
    entries.length > 0 &&
    (entries[0].message.role === "tool" ||
      (requireUserMessage &&
        !entries.some((entry) => entry.message.role === "user")));

  while (fromSequence > 1 && needsExpansion()) {
    const nextStart = Math.max(1, fromSequence - windowSize);
    const earlier = await sessions.getTranscriptEntries(sessionId, {
      fromSequence: nextStart,
      toSequence: fromSequence - 1,
    });
    entries = [...earlier, ...entries];
    fromSequence = nextStart;
  }

  return {
    entries,
    ...(fromSequence > 1
      ? {
          unreadHistory: {
            fromSequence: 1,
            toSequence: fromSequence - 1,
          },
        }
      : {}),
  };
}


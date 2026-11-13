import type { MindMessage } from "@ludens/core/protocol";
import {
  isNonNegativeInteger,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import { SessionError } from "@ludens/core/session/errors.ts";
import { validateMessageBatch } from "@ludens/core/session/message-validation.ts";
import type { SessionIo } from "@ludens/core/session/session-io.ts";
import {
  appendJsonLines,
  readJsonLines,
  truncateTrailingPartial,
} from "@ludens/core/session/session-io.ts";
import { parseStoredMessage } from "@ludens/core/session/stored-message.ts";
import type { TranscriptStore } from "@ludens/core/session/storage.ts";
import {
  normalizeSearchLimit,
  normalizeTranscriptRange,
  pendingAfter,
  snippetFor,
} from "@ludens/core/session/transcript-utils.ts";
import type {
  MessageId,
  SessionId,
  ToolCallId,
  TranscriptAppendResult,
  TranscriptDerivedState,
  TranscriptEntry,
  TranscriptRange,
  TranscriptSearchResult,
  TranscriptSequence,
} from "@ludens/core/session/types.ts";


function corrupt(message: string, cause?: unknown): SessionError {
  return new SessionError("transcript_corrupt", message, { cause });
}


function parseTranscriptEntries(raw: unknown[]): TranscriptEntry[] {
  return raw.map((candidate, index) => {
    const label = `transcript line ${index + 1}`;
    if (!isRecord(candidate)) {
      throw corrupt(`${label} must be an object`);
    }
    if (candidate.formatVersion !== 1) {
      throw corrupt(`${label} has an unsupported format version`);
    }
    if (
      typeof candidate.sequence !== "number" ||
      !Number.isInteger(candidate.sequence) ||
      candidate.sequence < 1
    ) {
      throw corrupt(`${label}.sequence must be a positive integer`);
    }
    if (!isNonNegativeInteger(candidate.appendedAt)) {
      throw corrupt(`${label}.appendedAt must be a non-negative integer`);
    }
    if (candidate.sequence !== index + 1) {
      throw corrupt(
        `${label}.sequence ${candidate.sequence} does not match expected ${
          index + 1
        }`
      );
    }
    return {
      sequence: candidate.sequence,
      appendedAt: candidate.appendedAt,
      message: parseStoredMessage(
        candidate.message,
        `${label}.message`,
        "transcript_corrupt"
      ),
    };
  });
}

async function readEntries(io: SessionIo, sessionId: SessionId) {
  const result = await readJsonLines(
    io,
    io.transcriptJsonl(sessionId),
    "transcript_corrupt",
    "transcript"
  );
  return {
    entries: parseTranscriptEntries(result.entries),
    trailingPartial: result.trailingPartial,
  };
}

export function createFileTranscriptStore(io: SessionIo): TranscriptStore {
  return {
    async append(sessionId, messages, appendedAt): Promise<TranscriptAppendResult> {
      if (messages.length === 0) {
        throw new SessionError(
          "invalid_message",
          "messages must be a non-empty array"
        );
      }
      await truncateTrailingPartial(io, io.transcriptJsonl(sessionId));
      const { entries } = await readEntries(io, sessionId);
      const firstSequence = entries.length + 1;
      const records = messages.map((message, index) => ({
        formatVersion: 1,
        sequence: firstSequence + index,
        appendedAt,
        message,
      }));
      await appendJsonLines(io, io.transcriptJsonl(sessionId), records);
      const lastSequence = firstSequence + messages.length - 1;
      return {
        firstSequence,
        lastSequence,
        version: lastSequence,
      };
    },

    async read(
      sessionId: SessionId,
      range?: TranscriptRange
    ): Promise<TranscriptEntry[]> {
      const normalized = normalizeTranscriptRange(range);
      const { entries } = await readEntries(io, sessionId);
      const filtered = entries.filter((entry) => {
        if (
          normalized.fromSequence !== undefined &&
          entry.sequence < normalized.fromSequence
        ) {
          return false;
        }
        if (
          normalized.toSequence !== undefined &&
          entry.sequence > normalized.toSequence
        ) {
          return false;
        }
        return true;
      });
      return normalized.limit === undefined
        ? filtered
        : filtered.slice(0, normalized.limit);
    },

    async lastSequence(sessionId: SessionId): Promise<TranscriptSequence> {
      const { entries } = await readEntries(io, sessionId);
      return entries.length === 0
        ? 0
        : entries[entries.length - 1].sequence;
    },

    async search(
      sessionId: SessionId,
      query: string,
      limit?: number
    ): Promise<TranscriptSearchResult[]> {
      const normalizedLimit = normalizeSearchLimit(limit);
      const normalizedQuery = query.trim();
      if (normalizedQuery.length === 0) {
        return [];
      }
      const { entries } = await readEntries(io, sessionId);
      return entries
        .flatMap((entry) => {
          const content = entry.message.content;
          if (
            typeof content !== "string" ||
            !content.toLowerCase().includes(normalizedQuery.toLowerCase())
          ) {
            return [];
          }
          return [
            {
              sequence: entry.sequence,
              messageId: entry.message.id,
              role: entry.message.role,
              snippet: snippetFor(content, normalizedQuery),
              createdAt: entry.message.createdAt,
            },
          ];
        })
        .slice(0, normalizedLimit);
    },

    async loadDerivedState(
      sessionId: SessionId
    ): Promise<TranscriptDerivedState> {
      const { entries, trailingPartial } = await readEntries(io, sessionId);
      if (entries.length === 0) {
        return {
          lastSequence: 0,
          pendingToolCalls: [],
          knownToolCallIds: [],
          messageIds: [],
          trailingPartial,
        };
      }
      let validated;
      try {
        validated = validateMessageBatch(
          entries.map((entry) => entry.message as unknown as MindMessage),
          {
            sessionId,
            seenMessageIds: new Set<MessageId>(),
            pendingToolCalls: new Set<ToolCallId>(),
            knownToolCallIds: new Set<ToolCallId>(),
          }
        );
      } catch (error) {
        if (error instanceof SessionError) {
          throw corrupt(error.message, error);
        }
        throw error;
      }

      return {
        lastSequence: entries.length === 0 ? 0 : entries[entries.length - 1].sequence,
        pendingToolCalls: pendingAfter(
          validated.addedToolCallIds,
          validated.resolvedToolCallIds
        ),
        knownToolCallIds: validated.addedToolCallIds,
        messageIds: validated.messageIds,
        trailingPartial,
      };
    },
  };
}

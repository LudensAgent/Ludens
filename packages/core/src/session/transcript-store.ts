import type { MindMessage } from "@ludens/core/protocol";
import {
  isNonNegativeInteger,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import { SessionError } from "@ludens/core/session/errors.ts";
import { validateMessageBatch } from "@ludens/core/session/message-validation.ts";
import { createJsonlCollection } from "@ludens/core/session/session-cache.ts";
import type { SessionCache } from "@ludens/core/session/session-cache.ts";
import type { SessionIo } from "@ludens/core/session/session-io.ts";
import { parseStoredMessage } from "@ludens/core/session/stored-message.ts";
import type { TranscriptStore } from "@ludens/core/session/storage.ts";
import { clone } from "@ludens/core/session/store-utils.ts";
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


function parseTranscriptEntry(candidate: unknown, index: number): TranscriptEntry {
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
}

export function createFileTranscriptStore(io: SessionIo): TranscriptStore {
  return createCachedFileTranscriptStore(io);
}

export function createCachedFileTranscriptStore(
  io: SessionIo,
  cache?: SessionCache
): TranscriptStore {
  const transcript = createJsonlCollection(io, cache, {
    kind: "transcript",
    path: io.transcriptJsonl,
    corruptCode: "transcript_corrupt",
    label: "transcript",
    parse: (value, _sessionId, index) => parseTranscriptEntry(value, index),
  });
  return {
    async append(sessionId, messages, appendedAt): Promise<TranscriptAppendResult> {
      if (messages.length === 0) {
        throw new SessionError(
          "invalid_message",
          "messages must be a non-empty array"
        );
      }
      return transcript.append(sessionId, (entries) => {
        const firstSequence = entries.length + 1;
        const lastSequence = firstSequence + messages.length - 1;
        return {
          records: messages.map((message, index) => ({
            formatVersion: 1,
            sequence: firstSequence + index,
            appendedAt,
            message,
          })),
          result: { firstSequence, lastSequence, version: lastSequence },
        };
      });
    },

    async read(
      sessionId: SessionId,
      range?: TranscriptRange
    ): Promise<TranscriptEntry[]> {
      const normalized = normalizeTranscriptRange(range);
      const { entries } = await transcript.read(sessionId);
      // Sequences are contiguous and start at one.
      const start = Math.max(0, (normalized.fromSequence ?? 1) - 1);
      const end = Math.min(
        normalized.toSequence ?? entries.length,
        normalized.limit === undefined ? entries.length : start + normalized.limit
      );
      return entries.slice(start, end).map(({ message, ...entry }) => ({
        ...entry,
        message: {
          ...message,
          ...(message.toolCalls === undefined ? {} : { toolCalls: clone(message.toolCalls) }),
          ...(message.metadata === undefined ? {} : { metadata: clone(message.metadata) }),
        },
      }));
    },

    async lastSequence(sessionId: SessionId): Promise<TranscriptSequence> {
      const { entries } = await transcript.read(sessionId);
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
      const { entries } = await transcript.read(sessionId);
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
      const { entries, trailingPartial } = await transcript.read(sessionId);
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

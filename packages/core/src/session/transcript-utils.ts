import {
  isNonNegativeInteger,
  isPositiveInteger,
} from "@ludensagent/core/protocol/guards.ts";
import { invalidInput } from "@ludensagent/core/session/errors.ts";
import type {
  ToolCallId,
  TranscriptEntry,
  TranscriptRange,
  TranscriptSearchResult,
} from "@ludensagent/core/session/types.ts";

export function normalizeTranscriptRange(
  range?: TranscriptRange
): TranscriptRange {
  if (range === undefined) {
    return {};
  }
  const { fromSequence, toSequence, limit } = range;
  if (fromSequence !== undefined && !isNonNegativeInteger(fromSequence)) {
    throw invalidInput("fromSequence must be a non-negative integer");
  }
  if (toSequence !== undefined && !isNonNegativeInteger(toSequence)) {
    throw invalidInput("toSequence must be a non-negative integer");
  }
  if (
    fromSequence !== undefined &&
    toSequence !== undefined &&
    fromSequence > toSequence
  ) {
    throw invalidInput("fromSequence must be <= toSequence");
  }
  if (limit !== undefined && !isPositiveInteger(limit)) {
    throw invalidInput("limit must be a positive integer");
  }
  return { fromSequence, toSequence, limit };
}

export function normalizeSearchLimit(limit?: number): number {
  if (limit === undefined) {
    return 50;
  }
  if (!isPositiveInteger(limit)) {
    throw invalidInput("limit must be a positive integer");
  }
  if (limit > 200) {
    throw invalidInput("limit must be <= 200");
  }
  return limit;
}

export function entriesInRange(entries: readonly TranscriptEntry[], range: TranscriptRange) {
  // Sequences are contiguous and start at one.
  const start = Math.max(0, (range.fromSequence ?? 1) - 1);
  const end = Math.min(
    range.toSequence ?? entries.length,
    range.limit === undefined ? entries.length : start + range.limit
  );
  return entries.slice(start, end);
}

export function snippetFor(
  content: string,
  query: string,
  index = content.toLowerCase().indexOf(query.toLowerCase())
): string {
  if (index === -1) {
    return "";
  }
  const start = Math.max(0, index - 40);
  const end = Math.min(content.length, index + query.length + 40);
  let snippet = content.slice(start, end).replace(/\s+/g, " ");
  if (start > 0) {
    snippet = `…${snippet}`;
  }
  if (end < content.length) {
    snippet = `${snippet}…`;
  }
  return snippet;
}

export function searchTranscriptEntries(
  entries: readonly TranscriptEntry[],
  query: string,
  limit: number
): TranscriptSearchResult[] {
  const needle = query.toLowerCase();
  const matches: TranscriptSearchResult[] = [];
  for (const { sequence, message } of entries) {
    const content = message.content;
    if (typeof content !== "string") continue;
    const index = content.toLowerCase().indexOf(needle);
    if (index === -1) continue;
    matches.push({
      sequence,
      messageId: message.id,
      role: message.role,
      snippet: snippetFor(content, query, index),
      createdAt: message.createdAt,
    });
    if (matches.length === limit) break;
  }
  return matches;
}

export function pendingAfter(
  added: readonly ToolCallId[],
  resolved: readonly ToolCallId[]
): ToolCallId[] {
  const pending = new Set<ToolCallId>(added);
  for (const id of resolved) {
    pending.delete(id);
  }
  return [...pending];
}

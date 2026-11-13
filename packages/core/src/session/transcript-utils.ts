import {
  isNonNegativeInteger,
  isPositiveInteger,
} from "@ludens/core/protocol/guards.ts";
import { invalidInput } from "@ludens/core/session/errors.ts";
import type { ToolCallId, TranscriptRange } from "@ludens/core/session/types.ts";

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

export function snippetFor(content: string, query: string): string {
  const index = content.toLowerCase().indexOf(query.toLowerCase());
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

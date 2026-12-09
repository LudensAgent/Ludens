/**
 * Shared exact gap-range normalization for P6 progress.
 *
 * Both the bounded ingress (coalescing) and the P6 journal (watermark
 * cross-record gaps) need the same sort/merge/cap policy; keeping it in one
 * place prevents the two layers from drifting.
 */

import type { ExecutionProgressSequenceGap } from "@ludensagent/core/execution/types.ts";

export function normalizeProgressGaps(
  gaps: readonly ExecutionProgressSequenceGap[],
  maxRanges: number,
): { gaps: ExecutionProgressSequenceGap[]; truncated: boolean } {
  const sorted = [...gaps].sort(
    (left, right) => left.fromSequence - right.fromSequence,
  );
  const merged: ExecutionProgressSequenceGap[] = [];
  for (const gap of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && gap.fromSequence <= last.toSequence + 1) {
      merged[merged.length - 1] = {
        fromSequence: last.fromSequence,
        toSequence: Math.max(last.toSequence, gap.toSequence),
      };
      continue;
    }
    merged.push({
      fromSequence: gap.fromSequence,
      toSequence: gap.toSequence,
    });
  }
  if (merged.length > maxRanges) {
    return { gaps: merged.slice(0, maxRanges), truncated: true };
  }
  return { gaps: merged, truncated: false };
}

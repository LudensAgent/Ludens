import type { ContextSignal } from "@ludensagent/core/context";
import { isPositiveInteger } from "@ludensagent/core/protocol/guards.ts";
import type { SkillFocusRefObservation } from "@ludensagent/core/skill-execution/types.ts";

/** Omitted or invalid limits use the default positive integer for that option. */
export interface FocusAlignmentTrackerOptions {
  readonly windowSize?: number;
  readonly minSamples?: number;
  readonly maxSessions?: number;
  readonly streakThreshold?: number;
}

export interface FocusAlignmentSignalOptions {
  /** When true, the active workspace has an explicit detour, so `focusRef: "detour"` counts as aligned. */
  readonly detourActive?: boolean;
}

export interface FocusAlignmentTracker {
  record(
    sessionId: string,
    entry: Pick<SkillFocusRefObservation, "focusRef" | "skillLabel" | "at">,
  ): void;
  signal(
    sessionId: string,
    activeChecklistItemId: string | undefined,
    createdAt: number,
    options?: FocusAlignmentSignalOptions,
  ): ContextSignal | undefined;
  clear(sessionId: string): void;
}

/** Compares a session's recent annotations, in recording order, with its current active item. */
export function createFocusAlignmentTracker(
  options: FocusAlignmentTrackerOptions = {},
): FocusAlignmentTracker {
  const limit = (value: number | undefined, fallback: number) =>
    isPositiveInteger(value) ? value : fallback;
  const windowSize = limit(options.windowSize, 12);
  const minSamples = limit(options.minSamples, 4);
  const maxSessions = limit(options.maxSessions, 64);
  const streakThreshold = limit(options.streakThreshold, 3);
  const sessions = new Map<string, (string | undefined)[]>();
  return {
    record(sessionId, { focusRef }) {
      const refs = sessions.get(sessionId) ?? [];
      if (refs.length === windowSize) refs.shift();
      refs.push(focusRef || undefined);
      // Only a recorded request refreshes the session's eviction order.
      sessions.delete(sessionId);
      sessions.set(sessionId, refs);
      if (sessions.size > maxSessions) {
        sessions.delete(sessions.keys().next().value!);
      }
    },
    signal(sessionId, activeChecklistItemId, createdAt, options) {
      const refs = sessions.get(sessionId);
      if (!activeChecklistItemId?.trim() || refs === undefined || refs.length < minSamples) {
        return undefined;
      }

      const detourActive = options?.detourActive === true;
      const isAligned = (ref: string | undefined): boolean =>
        ref === activeChecklistItemId || (detourActive && ref === "detour");
      const isExplicitUnaligned = (ref: string | undefined): boolean =>
        ref !== undefined && !isAligned(ref);
      const total = refs.length;
      const explicitUnaligned = refs.filter(isExplicitUnaligned);
      if (explicitUnaligned.length === 0) {
        return undefined;
      }
      const omittedCount = refs.filter((ref) => ref === undefined).length;
      const annotatedCount = total - omittedCount;
      const alignedCount = annotatedCount - explicitUnaligned.length;
      let trailingUnalignedStreak = 0;
      for (let i = total - 1; i >= 0; i -= 1) {
        if (!isExplicitUnaligned(refs[i])) {
          break;
        }
        trailingUnalignedStreak += 1;
      }
      const majorityThreshold = Math.min(streakThreshold, minSamples);
      const hasUnalignedStreak = trailingUnalignedStreak >= streakThreshold;
      const hasUnalignedMajority =
        explicitUnaligned.length >= majorityThreshold &&
        explicitUnaligned.length > alignedCount;
      if (!hasUnalignedStreak && !hasUnalignedMajority) {
        return undefined;
      }

      const detourCount = explicitUnaligned.filter((ref) => ref === "detour").length;
      const survivalCount = explicitUnaligned.filter((ref) => ref === "survival").length;
      const otherRefCount = explicitUnaligned.length - detourCount - survivalCount;
      const focusLabel = detourActive
        ? `${activeChecklistItemId} (active detour)`
        : activeChecklistItemId;
      const requestScope =
        omittedCount > 0
          ? `${total} skill requests (${annotatedCount} annotated, ${omittedCount} omitted)`
          : `${total} skill requests`;
      const detourNote =
        detourCount > 0
          ? " No active workspace detour is declared (setDetour marks intentional bounded side-trips as aligned)."
          : "";
      return {
        id: "session.focus-alignment-facts",
        kind: "observation",
        source: "runtime",
        createdAt,
        summary:
          `Focus alignment facts for active item ${focusLabel} over the last ${requestScope}. ` +
          `${alignedCount}/${annotatedCount} aligned, ${explicitUnaligned.length}/${annotatedCount} other ` +
          `(detour=${detourCount}, survival=${survivalCount}, other ref=${otherRefCount}, ` +
          `omitted=${omittedCount}, trailing unaligned streak=${trailingUnalignedStreak}).` +
          detourNote,
      };
    },
    clear(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

import type {
  ContextProjectionDecisionStore,
  ContextProjectionEntry,
} from "@ludensagent/core/context/types.ts";

/** Bounded first-seen projection decisions kept per Session composition. */
export const DEFAULT_MAX_PROJECTION_DECISIONS = 1024;

/**
 * A least-recently-used decision store. Reading a decision promotes it, so an
 * actively reused history message is not evicted by newer, one-off entries.
 * Eviction is a cache concern only: an evicted decision may be recomputed on a
 * later build, which can rewrite that one message.
 */
export function createProjectionDecisionStore(
  maxEntries: number = DEFAULT_MAX_PROJECTION_DECISIONS
): ContextProjectionDecisionStore {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("maxEntries must be a positive integer");
  }
  const entries = new Map<string, ContextProjectionEntry>();
  return {
    get(messageId) {
      const entry = entries.get(messageId);
      if (entry === undefined) {
        return undefined;
      }
      entries.delete(messageId);
      entries.set(messageId, entry);
      return entry;
    },
    set(messageId, entry) {
      entries.delete(messageId);
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) {
          entries.delete(oldest);
        }
      }
      entries.set(messageId, entry);
    },
  };
}

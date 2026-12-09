import { isNonNegativeInteger, isRecord } from "@ludensagent/core/protocol/guards.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import type {
  ContextEntry,
  ContextFreshness,
  PruneDroppedEntry,
  PruneOptions,
  PruneResult,
} from "@ludensagent/core/context/types.ts";

function invalid(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

const FRESHNESS_RANK: Record<ContextFreshness, number> = {
  historical: 0,
  unknown: 1,
  recent: 2,
  current: 3,
};

interface KeptEntry {
  entry: ContextEntry;
  index: number;
  preserved: boolean;
}

function invalidOptions(options: unknown): PruneOptions {
  if (!isRecord(options)) {
    throw invalid("prune options must be an object");
  }
  const now = options.now;
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw invalid("prune options.now must be a finite number");
  }
  const maxEntries = options.maxEntries;
  if (!isNonNegativeInteger(maxEntries)) {
    throw invalid("prune options.maxEntries must be a non-negative integer");
  }
  const preserve = options.preserve;
  if (!isRecord(preserve)) {
    throw invalid("prune options.preserve must be an object");
  }
  const flags = [
    "goals",
    "constraints",
    "activeExecutions",
    "decisions",
    "references",
  ] as const;
  for (const field of flags) {
    if (typeof preserve[field] !== "boolean") {
      throw invalid(`prune options.preserve.${field} must be a boolean`);
    }
  }
  return {
    now,
    maxEntries,
    preserve: {
      goals: preserve.goals as boolean,
      constraints: preserve.constraints as boolean,
      activeExecutions: preserve.activeExecutions as boolean,
      decisions: preserve.decisions as boolean,
      references: preserve.references as boolean,
    },
  };
}

function isPreserved(entry: ContextEntry, preserve: PruneOptions["preserve"]): boolean {
  const references = entry.references ?? [];
  if (preserve.decisions && entry.type === "decision") {
    return true;
  }
  if (
    preserve.activeExecutions &&
    entry.type === "execution" &&
    entry.freshness !== "historical"
  ) {
    return true;
  }
  if (preserve.goals && references.some((ref) => ref.startsWith("goal:"))) {
    return true;
  }
  if (
    preserve.constraints &&
    references.some((ref) => ref.startsWith("constraint:"))
  ) {
    return true;
  }
  return preserve.references && references.length > 0;
}

function duplicateKey(entry: ContextEntry): string | undefined {
  if (entry.contentHash === undefined) {
    return undefined;
  }
  return [entry.source, entry.sourceId ?? "", entry.contentHash].join("\u0000");
}

function supersessionKey(entry: ContextEntry): string | undefined {
  // Only state-like entries are superseded. Historical observations remain
  // independent evidence even when they share a source object.
  if (
    entry.sourceId === undefined ||
    (entry.type !== "state" && entry.type !== "execution")
  ) {
    return undefined;
  }
  return [entry.source, entry.sourceId, entry.type].join("\u0000");
}

/**
 * Deterministically removes duplicate, expired, superseded, and over-limit
 * entries from candidate context.
 *
 * Transcript messages are never touched. Preserved goals, constraints, active
 * executions, decisions, and referenced evidence survive expiry and limits.
 */
export function pruneEntries(
  entries: ContextEntry[],
  rawOptions: PruneOptions
): PruneResult {
  if (!Array.isArray(entries)) {
    throw invalid("entries must be an array");
  }
  const options = invalidOptions(rawOptions);
  const dropped: PruneDroppedEntry[] = [];

  let kept: KeptEntry[] = entries.map((entry, index) => ({
    entry,
    index,
    preserved: isPreserved(entry, options.preserve),
  }));

  const drop = (target: KeptEntry, reason: PruneDroppedEntry["reason"]): void => {
    dropped.push({ id: target.entry.id, reason });
  };

  // Expiry never removes preserved evidence.
  kept = kept.filter((candidate) => {
    const expiresAt = candidate.entry.expiresAt;
    if (
      expiresAt !== undefined &&
      expiresAt <= options.now &&
      !candidate.preserved
    ) {
      drop(candidate, "expired");
      return false;
    }
    return true;
  });

  // Duplicates share source, source id, and content hash. A preserved copy
  // replaces a non-preserved copy.
  const byDuplicateKey = new Map<string, KeptEntry>();
  kept = kept.filter((candidate) => {
    const key = duplicateKey(candidate.entry);
    if (key === undefined) {
      return true;
    }
    const existing = byDuplicateKey.get(key);
    if (existing === undefined) {
      byDuplicateKey.set(key, candidate);
      return true;
    }
    if (!existing.preserved && candidate.preserved) {
      drop(existing, "duplicate");
      existing.entry = candidate.entry;
      existing.preserved = true;
      return false;
    }
    drop(candidate, "duplicate");
    return false;
  });

  // A newer entry from the same source object replaces older state. If any
  // copy is preserved, keep the group intact rather than deleting evidence.
  const bySupersessionKey = new Map<string, KeptEntry[]>();
  for (const candidate of kept) {
    const key = supersessionKey(candidate.entry);
    if (key === undefined) {
      continue;
    }
    const group = bySupersessionKey.get(key) ?? [];
    group.push(candidate);
    bySupersessionKey.set(key, group);
  }
  const superseded = new Set<KeptEntry>();
  for (const group of bySupersessionKey.values()) {
    if (group.length < 2) {
      continue;
    }
    let newest = group[0];
    for (const candidate of group.slice(1)) {
      if (
        candidate.entry.createdAt > newest.entry.createdAt ||
        (candidate.entry.createdAt === newest.entry.createdAt &&
          candidate.index > newest.index)
      ) {
        newest = candidate;
      }
    }
    for (const candidate of group) {
      if (candidate !== newest && !candidate.preserved) {
        superseded.add(candidate);
        drop(candidate, "superseded");
      }
    }
  }
  kept = kept.filter((candidate) => !superseded.has(candidate));

  // Explicit zero importance is the caller's low-value signal. It never
  // overrides preservation and only applies when a limit is exceeded.
  if (kept.length > options.maxEntries) {
    kept = kept.filter((candidate) => {
      if (
        !candidate.preserved &&
        candidate.entry.importance === 0
      ) {
        drop(candidate, "low_value");
        return false;
      }
      return true;
    });
  }

  if (kept.length > options.maxEntries) {
    const removable = kept
      .filter((candidate) => !candidate.preserved)
      .sort(
        (a, b) =>
          FRESHNESS_RANK[a.entry.freshness] -
            FRESHNESS_RANK[b.entry.freshness] ||
          (a.entry.importance ?? 1) - (b.entry.importance ?? 1) ||
          a.entry.createdAt - b.entry.createdAt ||
          a.index - b.index
      );
    const removeCount = Math.max(0, kept.length - options.maxEntries);
    const removed = new Set(removable.slice(0, removeCount));
    for (const candidate of removed) {
      drop(candidate, "over_limit");
    }
    kept = kept.filter((candidate) => !removed.has(candidate));
  }

  return {
    entries: kept
      .sort((a, b) => a.index - b.index)
      .map((candidate) => candidate.entry),
    dropped,
  };
}

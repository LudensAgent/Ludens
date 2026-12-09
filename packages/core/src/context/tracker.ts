import type {
  ContextBuildTrace,
  ContextDroppedGroupTrace,
  ContextDroppedToolTrace,
  ContextEntry,
  ContextEntryTrace,
  ContextRetrievalTrace,
  ContextTokenBreakdown,
} from "@ludensagent/core/context/types.ts";

export interface ContextTracker {
  recordEntry(
    entry: ContextEntry,
    inclusion: {
      included: boolean;
      reason: string;

      /** Required so an unobserved count is never recorded as zero. */
      tokenCount: number;
    }
  ): void;

  recordDroppedTool(name: string, reason: string): void;
  recordSelectedGroup(groupId: string): void;
  recordDroppedGroup(groupId: string, reason: string): void;
  recordRetrieval(trace: ContextRetrievalTrace): void;

  snapshot(): ContextTrackerSnapshot;
}

export interface ContextTrackerSnapshot {
  entries: ContextEntryTrace[];
  droppedToolNames: string[];
  droppedTools: ContextDroppedToolTrace[];
  selectedGroupIds: string[];
  droppedGroups: ContextDroppedGroupTrace[];
  retrieval: ContextRetrievalTrace[];
}

/** Accumulates build evidence without copying entry bodies. */
export function createContextTracker(): ContextTracker {
  const entries: ContextEntryTrace[] = [];
  const droppedTools = new Map<string, ContextDroppedToolTrace>();
  const selectedGroupIds: string[] = [];
  const droppedGroups: ContextDroppedGroupTrace[] = [];
  const retrieval: ContextRetrievalTrace[] = [];

  return {
    recordEntry(entry, inclusion) {
      entries.push({
        entryId: entry.id,
        source: entry.source,
        ...(entry.sourceVersion === undefined
          ? {}
          : { sourceVersion: entry.sourceVersion }),
        ...(entry.contentHash === undefined
          ? {}
          : { contentHash: entry.contentHash }),
        tokenCount: inclusion.tokenCount,
        included: inclusion.included,
        reason: inclusion.reason,
      });
    },

    recordDroppedTool(name, reason) {
      if (!droppedTools.has(name)) {
        droppedTools.set(name, { name, reason });
      }
    },

    recordSelectedGroup(groupId) {
      if (!selectedGroupIds.includes(groupId)) {
        selectedGroupIds.push(groupId);
      }
    },

    recordDroppedGroup(groupId, reason) {
      droppedGroups.push({ groupId, reason });
    },

    recordRetrieval(trace) {
      retrieval.push({ ...trace });
    },

    snapshot() {
      const droppedToolList = [...droppedTools.values()].map((tool) => ({
        ...tool,
      }));
      return {
        entries: entries.map((entry) => ({ ...entry })),
        droppedToolNames: droppedToolList.map((tool) => tool.name),
        droppedTools: droppedToolList,
        selectedGroupIds: [...selectedGroupIds],
        droppedGroups: droppedGroups.map((group) => ({ ...group })),
        retrieval: retrieval.map((trace) => ({ ...trace })),
      };
    },
  };
}

type ContextTraceWithoutTrackerSections = Omit<
  ContextBuildTrace,
  | "entries"
  | "droppedToolNames"
  | "droppedTools"
  | "selectedGroupIds"
  | "droppedGroups"
  | "retrieval"
>;

/** Adds the trace sections captured by a tracker to a build trace. */
export function applyTrackerSections(
  tracker: ContextTracker,
  trace: ContextTraceWithoutTrackerSections
): ContextBuildTrace {
  const snapshot = tracker.snapshot();
  return {
    ...trace,
    entries: snapshot.entries,
    droppedToolNames: snapshot.droppedToolNames,
    droppedTools: snapshot.droppedTools,
    selectedGroupIds: snapshot.selectedGroupIds,
    droppedGroups: snapshot.droppedGroups,
    retrieval: snapshot.retrieval,
  };
}

/** Computes the hard input total from its parts. */
export function createTokenBreakdown(
  parts: Omit<ContextTokenBreakdown, "total">
): ContextTokenBreakdown {
  return {
    ...parts,
    total:
      parts.system +
      parts.runtime +
      parts.dynamic +
      parts.history +
      parts.tools,
  };
}

import {
  computeOnlineElapsedMs,
  type OfflineTimeInterval,
} from "@ludensagent/composition/goal-progress";
import type { WorkingContextStore } from "@ludensagent/core/context-state";
import type { SessionId } from "@ludensagent/core/protocol";

export const DEFAULT_MAX_SUSPENDED_NEWER_STAGES = 2;
export const DEFAULT_MAX_SUSPENDED_ONLINE_MS = 90 * 60_000;

export interface ArchiveStaleSuspendedStagesInput {
  readonly store: WorkingContextStore;
  readonly sessionId: SessionId;
  readonly now: number;
  readonly offlineIntervals: readonly OfflineTimeInterval[];
  readonly pausedIntervals: readonly OfflineTimeInterval[];
  readonly activeWorkspaceId?: string;
  readonly maxNewerStages?: number;
  readonly maxOnlineAgeMs?: number;
}

/** Closes stale suspended stages through the workspace revision check. */
export async function archiveStaleSuspendedStages({
  store,
  sessionId,
  now,
  offlineIntervals,
  pausedIntervals,
  activeWorkspaceId,
  maxNewerStages = DEFAULT_MAX_SUSPENDED_NEWER_STAGES,
  maxOnlineAgeMs = DEFAULT_MAX_SUSPENDED_ONLINE_MS,
}: ArchiveStaleSuspendedStagesInput): Promise<readonly string[]> {
  const listed = await store.list(sessionId, { limit: 32 });
  const isSuspendedStage = (entry: (typeof listed)[number]) =>
    entry.lifecycle === "suspended" &&
    entry.horizon !== "project" &&
    entry.workspaceId !== activeWorkspaceId;
  if (!listed.some(isSuspendedStage)) {
    return [];
  }

  const stages = (await Promise.all(
    listed
      .filter(entry => entry.horizon !== "project")
      .map(entry => store.get(sessionId, entry.workspaceId))
  )).filter(entry => entry !== null).filter(entry => entry.horizon !== "project");
  const excludedIntervals = [...offlineIntervals, ...pausedIntervals];
  const archivedIds: string[] = [];
  for (const candidate of stages.filter(isSuspendedStage)) {
    const newerStages = stages.filter(other =>
      other.workspaceId !== candidate.workspaceId && other.createdAt >= candidate.updatedAt
    ).length;
    const onlineAgeMs = computeOnlineElapsedMs(candidate.updatedAt, now, excludedIntervals);
    if (newerStages < maxNewerStages && onlineAgeMs < maxOnlineAgeMs) {
      continue;
    }
    const revisionReason = newerStages >= maxNewerStages
      ? `Auto-archived after ${newerStages} newer stages were created without resumption.`
      : `Auto-archived after ${Math.floor(onlineAgeMs / 60_000)} online minutes without resumption.`;
    try {
      await store.setLifecycle({
        sessionId,
        workspaceId: candidate.workspaceId,
        expectedRevision: candidate.revision,
        operationId: `auto-archive-suspended:${candidate.workspaceId}:r${candidate.revision}`,
        lifecycle: "closed",
        revisionReason,
      });
      archivedIds.push(candidate.workspaceId);
    } catch (error) {
      // The store can reject a concurrent close before it checks the revision.
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "revision_conflict" || error.code === "workspace_closed")
      ) {
        continue;
      }
      throw error;
    }
  }
  return archivedIds;
}

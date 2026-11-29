/**
 * Game-agnostic goal-level progress and stagnation fact tracker.
 *
 * Tracks consecutive runs with tool activity since the last checklist or
 * milestone completion, detour online duration, and stale summary lag for the
 * active workspace. Surfaces purely factual signals and a bounded deliberate-
 * mode escalation hint; never creates, edits, or selects goals or strategies.
 */

import type { ContextSignal } from "@ludens/core/context";
import {
  STALE_SUMMARY_REVISION_LAG,
  type WorkingContext,
  type WorkspaceRuntimeFacts,
} from "@ludens/core/context-state";

export interface OfflineTimeInterval {
  readonly from: number;
  readonly to?: number;
}

export interface GoalProgressTrackerOptions {
  /** Runs with tool activity without checklist/milestone completion before surfacing stagnation facts. */
  readonly stagnationRunsThreshold?: number;
  /** Runs spent inside an active detour before surfacing detour-duration facts. */
  readonly detourRunsThreshold?: number;
  /** Runs without completion when all remaining checklist items are blocked. */
  readonly allBlockedRunsThreshold?: number;
  /** Minimum run spacing between repeated stagnation signals. */
  readonly signalCooldownRuns?: number;
  /** Minimum run spacing between deliberate-mode escalations. */
  readonly escalationCooldownRuns?: number;
  /** Sliding window in runs used to detect repeated unfinished stage switching. */
  readonly switchWindowRuns?: number;
  /** Unfinished stage switches within `switchWindowRuns` before emitting thrashing facts & escalating. */
  readonly thrashingSwitchesThreshold?: number;
  readonly sessionKey: string;
}

export interface GoalProgressRunObservation {
  readonly workspace: WorkingContext | null;
  readonly previousWorkspace?: WorkingContext | null;
  readonly parentProject?: WorkingContext | null;
  readonly hasToolCalls: boolean;
  readonly at: number;
  readonly offlineIntervals?: readonly OfflineTimeInterval[];
}

interface ProjectMilestoneFacts {
  readonly stagesCompletedSinceMilestoneProgress?: number;
  readonly pendingProjectMilestones?: number;
}

export interface GoalProgressSnapshot extends ProjectMilestoneFacts {
  readonly workspaceId: string;
  readonly runsSinceLastProgress: number;
  readonly methodRevisionsSinceProgress?: number;
  readonly recentActionCounts?: ReadonlyArray<{
    readonly action: string;
    readonly count: number;
  }>;
  readonly onlineMsSinceLastProgress?: number;
  readonly blockedCount: number;
  readonly pendingCount: number;
  readonly detourOnlineMs?: number;
  readonly runsInDetour: number;
  readonly staleSummaryLag: number;
  readonly activeStageRuns: number;
  readonly recentUnfinishedSwitches: number;
  readonly switchWindowRuns: number;
}

export interface GoalProgressTracker {
  recordRun(observation: GoalProgressRunObservation): void;
  recordAction(action: string): void;
  snapshot(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): GoalProgressSnapshot | undefined;
  runtimeFacts(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): (Partial<WorkspaceRuntimeFacts> & ProjectMilestoneFacts) | undefined;
  signal(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): ContextSignal | undefined;
  consumeEscalation(): boolean;
  reset(): void;
}

const DEFAULT_STAGNATION_RUNS = 30;
const DEFAULT_DETOUR_RUNS = 10;
const DEFAULT_ALL_BLOCKED_RUNS = 4;
const DEFAULT_SIGNAL_COOLDOWN_RUNS = 10;
const DEFAULT_ESCALATION_COOLDOWN_RUNS = 12;
const DEFAULT_SWITCH_WINDOW_RUNS = 30;
const DEFAULT_THRASHING_SWITCHES = 3;

/**
 * Computes online elapsed milliseconds between `from` and `to`, subtracting
 * any overlapping offline intervals. Never counts offline time as gameplay.
 */
export function computeOnlineElapsedMs(
  from: number,
  to: number,
  offlineIntervals?: readonly OfflineTimeInterval[]
): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return 0;
  }
  let offlineMs = 0;
  if (offlineIntervals !== undefined && offlineIntervals.length > 0) {
    const merged: Array<{ start: number; end: number }> = [];
    const sorted = offlineIntervals
      .map((interval) => ({
        start: Math.max(from, interval.from),
        end: Math.min(to, interval.to ?? to),
      }))
      .filter((interval) => interval.end > interval.start)
      .sort((a, b) => a.start - b.start);
    for (const current of sorted) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && current.start <= prev.end) {
        prev.end = Math.max(prev.end, current.end);
      } else {
        merged.push({ ...current });
      }
    }
    for (const interval of merged) {
      offlineMs += interval.end - interval.start;
    }
  }
  return Math.max(0, to - from - offlineMs);
}

function progressSignature(workspace: WorkingContext): {
  readonly doneCount: number;
  readonly pendingCount: number;
  readonly blockedCount: number;
  readonly lastProgressAt?: number;
} {
  const checklist = (workspace.checklist ?? []).filter(
    (item) => item.status !== "dropped"
  );
  const milestones = (workspace.milestones ?? []).filter(
    (item) => item.status !== "dropped"
  );
  const doneCount =
    checklist.filter((item) => item.status === "done").length +
    milestones.filter((item) => item.status === "done").length;
  const pendingCount = checklist.filter(
    (item) => item.status === "pending" || item.status === "active"
  ).length;
  const blockedCount = checklist.filter(
    (item) => item.status === "blocked"
  ).length;
  return {
    doneCount,
    pendingCount,
    blockedCount,
    ...(workspace.lastProgressAt === undefined
      ? {}
      : { lastProgressAt: workspace.lastProgressAt }),
  };
}

export function extractObservedExecutionActions(
  description: {
    readonly root: { readonly namespace: string; readonly skillId: string };
    readonly nodes: ReadonlyArray<{
      readonly ref: { readonly namespace: string; readonly skillId: string };
    }>;
  },
  status: "completed" | "failed" | "cancelled",
): readonly string[] {
  if (description.root.namespace !== "ludens.sequence") {
    return [description.root.skillId];
  }
  if (status !== "completed") {
    // Do not attribute unexecuted planned sequence steps on failed/cancelled runs.
    return ["skill__sequence"];
  }
  return description.nodes
    .filter((node) => node.ref.namespace !== "ludens.sequence")
    .map((node) => node.ref.skillId);
}

export function createGoalProgressTracker(
  options: GoalProgressTrackerOptions
): GoalProgressTracker {
  const stagnationThreshold =
    options.stagnationRunsThreshold ?? DEFAULT_STAGNATION_RUNS;
  const detourThreshold = options.detourRunsThreshold ?? DEFAULT_DETOUR_RUNS;
  const allBlockedThreshold =
    options.allBlockedRunsThreshold ?? DEFAULT_ALL_BLOCKED_RUNS;
  const signalCooldown =
    options.signalCooldownRuns ?? DEFAULT_SIGNAL_COOLDOWN_RUNS;
  const escalationCooldown =
    options.escalationCooldownRuns ?? DEFAULT_ESCALATION_COOLDOWN_RUNS;
  const switchWindowRuns =
    options.switchWindowRuns ?? DEFAULT_SWITCH_WINDOW_RUNS;
  const thrashingThreshold =
    options.thrashingSwitchesThreshold ?? DEFAULT_THRASHING_SWITCHES;

  let trackedWorkspaceId: string | null = null;
  let trackedHorizon: WorkingContext["horizon"];
  let trackedChecklistComplete = false;
  let lastUnfinishedStageId: string | null = null;
  let lastDoneCount = 0;
  let lastProgressAt: number | undefined;
  let runsSinceLastProgress = 0;
  let lastMethodRevision: number | undefined;
  let methodRevisionsSinceProgress = 0;
  const actionCountsSinceProgress = new Map<string, number>();
  let stageStartedAt = 0;
  let stageRuns = 0;
  let totalRuns = 0;
  let unfinishedSwitchRuns: number[] = [];
  let survivalUrgentExemptionRuns: number[] = [];
  let projectWorkspaceId: string | undefined;
  let milestoneDone = 0;
  let pendingProjectMilestones = 0;
  let stagesCompletedSinceMilestoneProgress = 0;
  let lastProjectSignalAtRun = -Infinity;
  let lastThrashingSignalAtRun = -Infinity;
  let lastThrashingEscalationAtRun = -Infinity;
  let trackedDetourStartedAt: number | undefined;
  let trackedDetourReason: string | undefined;
  let runsInDetour = 0;
  let blockedCount = 0;
  let pendingCount = 0;
  let staleSummaryLag = 0;
  let lastSignalAtRuns = -Infinity;
  let lastEscalationAtRuns = -Infinity;
  let pendingEscalation = false;
  let pendingPlanningEscalation = false;
  let hasSeenOpenWorkspace = false;
  let escalatedEmptyWorkspace = false;
  let escalatedProjectWorkspaceId: string | null = null;
  let signalSeq = 0;

  const clearStagnation = (): void => {
    trackedWorkspaceId = null;
    trackedHorizon = undefined;
    trackedChecklistComplete = false;
    lastDoneCount = 0;
    lastProgressAt = undefined;
    runsSinceLastProgress = 0;
    lastMethodRevision = undefined;
    methodRevisionsSinceProgress = 0;
    actionCountsSinceProgress.clear();
    trackedDetourStartedAt = undefined;
    trackedDetourReason = undefined;
    runsInDetour = 0;
    blockedCount = 0;
    pendingCount = 0;
    staleSummaryLag = 0;
    lastSignalAtRuns = -Infinity;
    lastEscalationAtRuns = -Infinity;
    pendingEscalation = false;
  };

  const clearState = (): void => {
    clearStagnation();
    totalRuns = 0;
    unfinishedSwitchRuns = [];
    survivalUrgentExemptionRuns = [];
    lastUnfinishedStageId = null;
    projectWorkspaceId = undefined;
    milestoneDone = 0;
    pendingProjectMilestones = 0;
    stagesCompletedSinceMilestoneProgress = 0;
    lastProjectSignalAtRun = -Infinity;
    lastThrashingSignalAtRun = -Infinity;
    lastThrashingEscalationAtRun = -Infinity;
    pendingPlanningEscalation = false;
    hasSeenOpenWorkspace = false;
    escalatedEmptyWorkspace = false;
    escalatedProjectWorkspaceId = null;
  };

  const meetsStagnationCondition = (): boolean => {
    if (trackedChecklistComplete) return false;
    const allBlocked = pendingCount === 0 && blockedCount > 0;
    return (
      runsSinceLastProgress >= stagnationThreshold ||
      runsInDetour >= detourThreshold ||
      (allBlocked && runsSinceLastProgress >= allBlockedThreshold)
    );
  };

  const projectFacts = () => stagesCompletedSinceMilestoneProgress > 0 && pendingProjectMilestones > 0
    ? { stagesCompletedSinceMilestoneProgress, pendingProjectMilestones } : undefined;

  return {
    recordRun(observation) {
      if (observation.hasToolCalls) {
        totalRuns += 1;
        const cutoff = totalRuns - switchWindowRuns;
        unfinishedSwitchRuns = unfinishedSwitchRuns.filter(run => run > cutoff);
        survivalUrgentExemptionRuns = survivalUrgentExemptionRuns.filter(run => run > cutoff);
      }
      const ws = observation.workspace;
      const activeId = ws?.lifecycle === "open" ? ws.workspaceId : null;
      let completedStage = false;
      if (trackedWorkspaceId !== null && trackedHorizon !== "project" && trackedWorkspaceId !== activeId) {
        const final = observation.previousWorkspace?.workspaceId === trackedWorkspaceId
          ? observation.previousWorkspace : ws?.workspaceId === trackedWorkspaceId ? ws : undefined;
        const outgoing = final ? progressSignature(final) : { pendingCount, blockedCount };
        lastUnfinishedStageId = outgoing.pendingCount > 0 ? trackedWorkspaceId : null;
        completedStage = outgoing.pendingCount === 0 && outgoing.blockedCount === 0 &&
          (final ? final.lifecycle === "closed" : trackedChecklistComplete);
      }
      const project = observation.parentProject ?? (ws?.horizon === "project" ? ws : undefined);
      if (project || activeId !== null) {
        const milestones = project?.milestones ?? [];
        const done = milestones.filter(item => item.status === "done").length;
        pendingProjectMilestones = milestones.filter(item => item.status !== "done" && item.status !== "dropped").length;
        if (project?.workspaceId !== projectWorkspaceId || done > milestoneDone) {
          stagesCompletedSinceMilestoneProgress = 0;
          lastProjectSignalAtRun = -Infinity;
        } else if (completedStage && pendingProjectMilestones > 0) {
          stagesCompletedSinceMilestoneProgress += 1;
        }
        projectWorkspaceId = project?.workspaceId;
        milestoneDone = done;
      }
      if (ws === null || ws.lifecycle !== "open") {
        clearStagnation();
        escalatedProjectWorkspaceId = null;
        if (hasSeenOpenWorkspace && !escalatedEmptyWorkspace) {
          pendingPlanningEscalation = true;
          escalatedEmptyWorkspace = true;
        }
        return;
      }
      hasSeenOpenWorkspace = true;
      escalatedEmptyWorkspace = false;
      if (ws.horizon === "project") {
        if (escalatedProjectWorkspaceId !== ws.workspaceId) {
          pendingPlanningEscalation = true;
          escalatedProjectWorkspaceId = ws.workspaceId;
        }
      } else {
        escalatedProjectWorkspaceId = null;
      }
      const sig = progressSignature(ws);
      const switchedWorkspace = trackedWorkspaceId !== ws.workspaceId;
      const checklistComplete = ws.horizon !== "project" && (ws.checklist?.length ?? 0) > 0 &&
        sig.pendingCount === 0 && sig.blockedCount === 0;
      const checklistStateChanged = trackedChecklistComplete !== checklistComplete;
      trackedChecklistComplete = checklistComplete;
      if (ws.horizon !== "project" && lastUnfinishedStageId !== null && lastUnfinishedStageId !== ws.workspaceId) {
        const switchRunMark = totalRuns === 0 ? 1 : totalRuns;
        if (ws.switchKind === "survival_urgent" && survivalUrgentExemptionRuns.length === 0) {
          survivalUrgentExemptionRuns.push(switchRunMark);
        } else {
          unfinishedSwitchRuns.push(switchRunMark);
        }
      }
      lastUnfinishedStageId = null;
      const progressed =
        !switchedWorkspace &&
        (sig.doneCount > lastDoneCount ||
          (sig.lastProgressAt !== undefined &&
            (lastProgressAt === undefined || sig.lastProgressAt > lastProgressAt)));

      if (switchedWorkspace) {
        stageStartedAt = observation.at;
        stageRuns = 0;
      }
      if (observation.hasToolCalls) stageRuns += 1;
      trackedHorizon = ws.horizon;
      if (switchedWorkspace || progressed || checklistStateChanged) {
        trackedWorkspaceId = ws.workspaceId;
        lastDoneCount = sig.doneCount;
        lastProgressAt = sig.lastProgressAt ?? ws.createdAt;
        runsSinceLastProgress =
          (switchedWorkspace || checklistStateChanged) && !checklistComplete && !progressed && observation.hasToolCalls ? 1 : 0;
        lastMethodRevision = ws.currentMethodRevision;
        methodRevisionsSinceProgress = 0;
        actionCountsSinceProgress.clear();
        lastSignalAtRuns = -Infinity;
        lastEscalationAtRuns = -Infinity;
        pendingEscalation = false;
      } else {
        if (
          ws.currentMethodRevision !== undefined &&
          lastMethodRevision !== undefined &&
          ws.currentMethodRevision > lastMethodRevision
        ) {
          methodRevisionsSinceProgress += 1;
        }
        if (ws.currentMethodRevision !== undefined) {
          lastMethodRevision = ws.currentMethodRevision;
        }
        if (observation.hasToolCalls) {
          runsSinceLastProgress += 1;
        }
      }

      if (ws.detour === undefined) {
        trackedDetourStartedAt = undefined;
        trackedDetourReason = undefined;
        runsInDetour = 0;
      } else if (
        switchedWorkspace ||
        checklistStateChanged ||
        trackedDetourStartedAt !== ws.detour.startedAt
      ) {
        trackedDetourStartedAt = ws.detour.startedAt;
        trackedDetourReason = ws.detour.reason;
        runsInDetour = observation.hasToolCalls ? 1 : 0;
      } else if (observation.hasToolCalls) {
        runsInDetour += 1;
      }

      blockedCount = sig.blockedCount;
      pendingCount = sig.pendingCount;
      staleSummaryLag =
        ws.summary.length === 0
          ? 0
          : Math.max(0, ws.revision - (ws.summaryRevision ?? 1));

      const allBlocked = pendingCount === 0 && blockedCount > 0;
      const thrashingDue =
        unfinishedSwitchRuns.length >= thrashingThreshold &&
        totalRuns - lastThrashingEscalationAtRun >= escalationCooldown;
      const stagnationDue =
        (runsSinceLastProgress >= stagnationThreshold &&
          runsSinceLastProgress - lastEscalationAtRuns >= escalationCooldown) ||
        (allBlocked &&
          runsSinceLastProgress >= allBlockedThreshold &&
          lastEscalationAtRuns < 0);
      if ((!checklistComplete && stagnationDue) || thrashingDue) {
        pendingEscalation = true;
        if (thrashingDue) {
          lastThrashingEscalationAtRun = totalRuns;
        }
      }
    },

    recordAction(action) {
      const normalized = action.trim();
      if (normalized.length === 0) return;
      const existing = actionCountsSinceProgress.get(normalized);
      if (existing !== undefined) {
        actionCountsSinceProgress.set(normalized, existing + 1);
      } else if (actionCountsSinceProgress.size < 64) {
        actionCountsSinceProgress.set(normalized, 1);
      }
    },

    snapshot(now, offlineIntervals) {
      if (trackedWorkspaceId === null) {
        return undefined;
      }
      const onlineMsSinceLastProgress =
        lastProgressAt === undefined
          ? undefined
          : computeOnlineElapsedMs(lastProgressAt, now, offlineIntervals);
      const detourOnlineMs =
        trackedDetourStartedAt === undefined
          ? undefined
          : computeOnlineElapsedMs(trackedDetourStartedAt, now, offlineIntervals);
      const recentActionCounts =
        actionCountsSinceProgress.size === 0
          ? undefined
          : [...actionCountsSinceProgress.entries()]
              .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
              .slice(0, 3)
              .map(([action, count]) => ({ action, count }));
      return {
        workspaceId: trackedWorkspaceId,
        runsSinceLastProgress,
        ...(methodRevisionsSinceProgress > 0
          ? { methodRevisionsSinceProgress }
          : {}),
        ...(recentActionCounts === undefined ? {} : { recentActionCounts }),
        ...(onlineMsSinceLastProgress === undefined
          ? {}
          : { onlineMsSinceLastProgress }),
        blockedCount,
        pendingCount,
        ...(detourOnlineMs === undefined ? {} : { detourOnlineMs }),
        runsInDetour,
        staleSummaryLag,
        activeStageRuns: trackedHorizon === "project" ? 0 : stageRuns,
        recentUnfinishedSwitches: unfinishedSwitchRuns.length,
        switchWindowRuns,
        ...projectFacts(),
      };
    },

    runtimeFacts(now, offlineIntervals) {
      const snap = this.snapshot(now, offlineIntervals);
      if (snap === undefined) {
        const project = projectFacts();
        return unfinishedSwitchRuns.length > 0
          ? { recentUnfinishedSwitches: unfinishedSwitchRuns.length, switchWindowRuns, ...project } : project;
      }
      return {
        onlineNowMs:
          lastProgressAt === undefined ||
          snap.onlineMsSinceLastProgress === undefined
            ? now
            : lastProgressAt + snap.onlineMsSinceLastProgress,
        runsSinceLastProgress: snap.runsSinceLastProgress,
        ...(snap.methodRevisionsSinceProgress === undefined
          ? {}
          : { methodRevisionsSinceProgress: snap.methodRevisionsSinceProgress }),
        ...(snap.recentActionCounts === undefined
          ? {}
          : { recentActionCounts: snap.recentActionCounts }),
        activeStageRuns: snap.activeStageRuns,
        stageWorkspaceId: snap.workspaceId,
        stageRuns,
        stageOnlineMs: computeOnlineElapsedMs(stageStartedAt, now, offlineIntervals),
        recentUnfinishedSwitches: snap.recentUnfinishedSwitches,
        switchWindowRuns: snap.switchWindowRuns,
        ...projectFacts(),
        ...(snap.detourOnlineMs === undefined
          ? {}
          : { detourOnlineMs: snap.detourOnlineMs }),
      };
    },

    signal(now, offlineIntervals) {
      if (
        trackedWorkspaceId !== null &&
        unfinishedSwitchRuns.length >= thrashingThreshold &&
        totalRuns - lastThrashingSignalAtRun >= signalCooldown
      ) {
        lastThrashingSignalAtRun = totalRuns;
        signalSeq += 1;
        const facts: Record<string, unknown> = {
          fact: "goal_switching_thrashing",
          workspaceId: trackedWorkspaceId,
          recentUnfinishedSwitches: unfinishedSwitchRuns.length,
          switchWindowRuns,
          activeStageRuns: trackedHorizon === "project" ? 0 : stageRuns,
          note: "Factual switching report only. The runtime never changes your goal or strategy. Brief side-trips (such as resupplying, clearing inventory, or short detours) can be tracked with setDetour and anchors while keeping the unfinished stage active.",
        };
        return {
          id: `session:${options.sessionKey}:goal-progress-facts:${signalSeq}`,
          kind: "event",
          source: "goal_progress_facts",
          summary: JSON.stringify(facts),
          createdAt: now,
        };
      }
      if (pendingProjectMilestones > 0 && stagesCompletedSinceMilestoneProgress >= 3 && totalRuns - lastProjectSignalAtRun >= signalCooldown) {
        lastProjectSignalAtRun = totalRuns;
        const fact = "project_milestone_stagnation";
        return {
          id: `session:${options.sessionKey}:goal-progress-facts:${++signalSeq}`,
          kind: "event",
          source: "goal_progress_facts",
          summary: JSON.stringify({ fact, kind: fact, projectWorkspaceId, stagesCompletedSinceMilestoneProgress, pendingProjectMilestones }),
          createdAt: now,
        };
      }
      if (trackedWorkspaceId === null || !meetsStagnationCondition()) {
        return undefined;
      }
      const currentProgressCount = Math.max(runsSinceLastProgress, runsInDetour);
      if (currentProgressCount - lastSignalAtRuns < signalCooldown) {
        return undefined;
      }
      lastSignalAtRuns = currentProgressCount;
      signalSeq += 1;
      const snap = this.snapshot(now, offlineIntervals);
      const facts: Record<string, unknown> = {
        fact: "goal_progress_stagnation",
        workspaceId: trackedWorkspaceId,
        runsSinceLastProgress,
        ...(snap?.onlineMsSinceLastProgress === undefined
          ? {}
          : {
              onlineMinutesSinceProgress: Math.round(
                snap.onlineMsSinceLastProgress / 60_000
              ),
            }),
        pendingChecklistItems: pendingCount,
        blockedChecklistItems: blockedCount,
        ...(trackedDetourReason === undefined
          ? {}
          : {
              activeDetour: trackedDetourReason,
              runsInDetour,
              ...(snap?.detourOnlineMs === undefined
                ? {}
                : {
                    detourOnlineMinutes: Math.round(
                      snap.detourOnlineMs / 60_000
                    ),
                  }),
            }),
        ...(staleSummaryLag >= STALE_SUMMARY_REVISION_LAG
          ? { staleSummaryRevisionLag: staleSummaryLag }
          : {}),
        note: "Factual progress report only; the runtime never changes your goal or strategy. Long-range exploration or multi-stage work can legitimately span many runs before a checklist item completes.",
      };
      return {
        id: `session:${options.sessionKey}:goal-progress-facts:${signalSeq}`,
        kind: "event",
        source: "goal_progress_facts",
        summary: JSON.stringify(facts),
        createdAt: now,
      };
    },

    consumeEscalation() {
      if (pendingEscalation) {
        pendingEscalation = false;
        pendingPlanningEscalation = false;
        lastEscalationAtRuns = runsSinceLastProgress;
        return true;
      }
      if (pendingPlanningEscalation) {
        pendingPlanningEscalation = false;
        return true;
      }
      return false;
    },

    reset() {
      clearState();
    },
  };
}

export interface AffectVector {
  readonly energy: number;
  readonly boredom: number;
  readonly frustration: number;
  readonly satisfaction: number;
  readonly curiosity: number;
}

export type AffectMode = "working" | "waiting" | "idle";

export interface AffectConfig {
  readonly stallOnlineMinutes: number;
  readonly stallRuns: number;
  readonly milestoneStallStagesThreshold: number;
  readonly frustrationReviewThreshold: number;
  readonly boredomReviewThreshold: number;
  readonly reviewCooldownMinMinutes: number;
  readonly reviewCooldownMaxMinutes: number;
  readonly reviewCooldownRuns: number;
  readonly overdueStageMinutes: number;
  readonly overdueStageRuns: number;
  readonly allBlockedRunsThreshold: number;
  readonly recentFailureWindow: number;
  readonly recentFailureThreshold: number;
  readonly recentFailureMinStallRuns: number;
}

export type AffectEvent =
  | { readonly type: "execution_completed"; readonly sameActionStreak?: number }
  | { readonly type: "execution_failed" }
  | { readonly type: "repetition_detected" }
  | { readonly type: "severe_setback" }
  | { readonly type: "minor_setback" }
  | { readonly type: "novelty"; readonly strength?: number }
  | { readonly type: "stagnant_run"; readonly allBlocked?: boolean }
  | { readonly type: "checklist_progress"; readonly microStageChurn?: boolean }
  | { readonly type: "stage_completed"; readonly microStageChurn?: boolean }
  | { readonly type: "milestone_completed" }
  | { readonly type: "stage_switched"; readonly fromStruggle?: boolean; readonly prematureAbandon?: boolean };

export interface AffectDriver {
  readonly kind: string;
  readonly detail: string;
  readonly at: number;
}

export type AffectStageOutcome = "completed" | "suspended" | "switched" | "abandoned";

export interface AffectStageSnapshot {
  readonly workspaceId?: string;
  readonly horizon?: "project" | "stage";
  readonly goal?: string;
  readonly stageOnlineMs: number;
  readonly stageRuns: number;
  readonly stalledOnlineMs: number;
  readonly runsSinceLastProgress: number;
  readonly checklistDone: number;
  readonly checklistTotal: number;
  readonly pendingCount: number;
  readonly blockedCount: number;
  readonly recentExecutionsCount: number;
  readonly recentFailuresCount: number;
}

export interface AffectStageHistoryEntry {
  readonly goal: string;
  readonly horizon?: "project" | "stage";
  readonly onlineMinutes: number;
  readonly runs: number;
  readonly outcome: AffectStageOutcome;
  readonly checklistDone: number;
  readonly checklistTotal: number;
  readonly endedAt: number;
}

export interface AffectReviewClock {
  readonly lastReviewOnlineMs: number;
  readonly lastReviewTotalRuns: number;
  readonly cooldownOnlineMs: number;
  readonly totalOnlineMs: number;
  readonly totalRuns: number;
}

export type AffectReviewTrigger =
  | "frustration_stalled"
  | "boredom_stalled"
  | "stage_overdue"
  | "all_blocked"
  | "repeated_failures"
  | "milestone_stalled";

export interface AffectReviewAssessment {
  readonly stalled: boolean;
  readonly cooldownElapsed: boolean;
  readonly reviewDue: boolean;
  readonly triggers: readonly AffectReviewTrigger[];
  readonly labels: readonly string[];
  readonly summary: string;
  readonly reason?: string;
}

export interface AffectCognitionState {
  readonly vector: AffectVector;
  readonly config?: Partial<AffectConfig>;
  readonly stage?: AffectStageSnapshot;
  readonly stagesCompletedSinceMilestoneProgress?: number;
  readonly lastMilestoneReviewStages?: number;
  readonly recentStages?: readonly AffectStageHistoryEntry[];
  readonly recentDrivers?: readonly AffectDriver[];
  readonly reviewClock?: AffectReviewClock;
  readonly now?: number;
}

export interface AffectDomainResults extends AffectReviewAssessment {
  readonly vector: AffectVector;
  readonly stage?: AffectStageSnapshot;
  readonly recentStages: readonly AffectStageHistoryEntry[];
  readonly recentDrivers: readonly AffectDriver[];
}

import type {
  AffectCognitionState, AffectDriver, AffectEvent, AffectReviewAssessment, AffectReviewTrigger, AffectStageSnapshot,
  AffectConfig, AffectMode, AffectVector,
} from "@ludens/cognitive-resources/cognition/affect/types";

export const DEFAULT_AFFECT_VECTOR = Object.freeze({
  energy: 0.9, boredom: 0.2, frustration: 0, satisfaction: 0.4, curiosity: 0.6,
});

export const DEFAULT_AFFECT_CONFIG: AffectConfig = Object.freeze({
  stallOnlineMinutes: 60,
  stallRuns: 100,
  milestoneStallStagesThreshold: 5,
  frustrationReviewThreshold: 0.85,
  boredomReviewThreshold: 0.85,
  reviewCooldownMinMinutes: 45,
  reviewCooldownMaxMinutes: 60,
  reviewCooldownRuns: 40,
  overdueStageMinutes: 90,
  overdueStageRuns: 120,
  allBlockedRunsThreshold: 6,
  recentFailureWindow: 16,
  recentFailureThreshold: 12,
  recentFailureMinStallRuns: 30,
});

export function resolveAffectConfig(partial?: Partial<AffectConfig>): AffectConfig {
  if (!partial) return DEFAULT_AFFECT_CONFIG;
  const overrides = Object.entries(partial).filter(([, value]) => value !== undefined);
  return { ...DEFAULT_AFFECT_CONFIG, ...Object.fromEntries(overrides) };
}

export function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
}

function clampVector({ energy, boredom, frustration, satisfaction, curiosity }: AffectVector): AffectVector {
  return {
    energy: clamp01(energy), boredom: clamp01(boredom), frustration: clamp01(frustration),
    satisfaction: clamp01(satisfaction), curiosity: clamp01(curiosity),
  };
}

/** Advance the model using only time spent online and observing. */
export function relaxAffect(
  vector: AffectVector, onlineSeconds: number, mode: AffectMode,
  opts?: { readonly stalled?: boolean; readonly allBlocked?: boolean },
): AffectVector {
  if (!Number.isFinite(onlineSeconds) || onlineSeconds <= 0) return clampVector(vector);
  const k = Math.min(1, onlineSeconds / 600);
  const boredomRate = mode === "waiting" ? 1 / 1200
    : mode === "idle" ? -1 / 1200 : 1 / (opts?.stalled ? 4800 : 14400);
  return clampVector({
    energy: vector.energy + onlineSeconds / (mode === "working" ? -10800 : 900),
    boredom: vector.boredom + onlineSeconds * boredomRate,
    frustration: opts?.stalled
      ? vector.frustration + onlineSeconds / (opts.allBlocked ? 1200 : 2400)
      : vector.frustration * (1 - k * 0.8),
    satisfaction: vector.satisfaction + (0.35 - vector.satisfaction) * k * 1.5,
    curiosity: vector.curiosity + (0.5 - vector.curiosity) * k * 0.3,
  });
}

export function applyAffectEvent(
  vector: AffectVector,
  event: AffectEvent,
  opts?: { readonly stalled?: boolean; readonly milestoneStalled?: boolean },
): AffectVector {
  let { energy, boredom, frustration, satisfaction, curiosity } = vector;
  switch (event.type) {
    case "execution_completed":
      if (!opts?.stalled) frustration -= 0.02;
      if ((event.sameActionStreak ?? 0) >= 6) {
        boredom += opts?.stalled ? 0.03 : 0.01;
        if (opts?.stalled) frustration += 0.02;
      } else if (!opts?.stalled && !opts?.milestoneStalled) {
        boredom -= 0.01;
      }
      break;
    case "execution_failed":
      frustration += 0.015;
      satisfaction -= 0.005;
      break;
    case "repetition_detected":
      frustration += 0.02;
      boredom += 0.015;
      break;
    case "severe_setback":
      frustration += 0.18;
      satisfaction -= 0.12;
      energy -= 0.06;
      break;
    case "minor_setback":
      frustration += 0.04;
      energy -= 0.02;
      break;
    case "novelty": {
      const strength = clamp01(event.strength ?? 1);
      curiosity += 0.15 * strength;
      boredom -= 0.18 * strength;
      satisfaction += 0.04 * strength;
      break;
    }
    case "stagnant_run":
      frustration += event.allBlocked ? 0.04 : 0.015;
      boredom += 0.015;
      break;
    case "checklist_progress":
      if (event.microStageChurn) {
        frustration -= 0.03;
        break;
      }
      energy += 0.08;
      satisfaction += 0.15;
      frustration -= 0.20;
      boredom -= 0.12;
      break;
    case "stage_completed":
      if (event.microStageChurn) {
        boredom += 0.08;
        frustration *= 0.95;
        break;
      }
      energy += 0.15;
      satisfaction += 0.25;
      frustration -= 0.25;
      boredom -= 0.20;
      break;
    case "milestone_completed":
      energy += 0.20;
      satisfaction += 0.30;
      boredom -= 0.25;
      curiosity += 0.10;
      break;
    case "stage_switched":
      frustration *= 0.90;
      boredom += 0.02;
      break;
  }
  return clampVector({ energy, boredom, frustration, satisfaction, curiosity });
}

function affectSignals({ frustration, boredom, energy, satisfaction, curiosity }: AffectVector) {
  const signals: { label: string; value: number }[] = [];
  if (frustration >= 0.50) signals.push({ label: frustration >= 0.75 ? "frustrated" : "mildly_frustrated", value: frustration });
  if (boredom >= 0.55) signals.push({ label: boredom >= 0.75 ? "bored" : "restless", value: boredom });
  if (energy < 0.45) signals.push({ label: energy < 0.25 ? "fatigued" : "tired", value: energy });
  if (satisfaction >= 0.65) signals.push({ label: "satisfied", value: satisfaction });
  if (satisfaction < 0.15) signals.push({ label: "discouraged", value: satisfaction });
  if (curiosity >= 0.70) signals.push({ label: "curious", value: curiosity });
  return signals;
}

export function affectLabels(vector: AffectVector): readonly string[] {
  const signals = affectSignals(vector);
  return signals.length ? signals.map(signal => signal.label) : ["steady"];
}

function milestoneStallFact(closedStages: number) {
  return `${closedStages} stages closed without milestone progress`;
}

export function describeAffect(
  vector: AffectVector,
  context?: {
    readonly stage?: AffectStageSnapshot;
    readonly recentDrivers?: readonly AffectDriver[];
    readonly stalled?: boolean;
    readonly stagesCompletedSinceMilestoneProgress?: number;
    readonly milestoneStallStagesThreshold?: number;
  },
): string {
  const mood = affectSignals(vector).map(({ label, value }) => `${label} (${value.toFixed(2)})`).join(", ") || "steady";
  const facts: string[] = [];
  const stage = context?.stage;
  if (stage) {
    const stalled = context?.stalled ?? (
      stage.runsSinceLastProgress >= DEFAULT_AFFECT_CONFIG.stallRuns ||
      stage.stalledOnlineMs >= DEFAULT_AFFECT_CONFIG.stallOnlineMinutes * 60000
    );
    if (stalled || (stage.blockedCount > 0 && stage.pendingCount === 0)) {
      facts.push(`${Math.floor(stage.stalledOnlineMs / 60000)}m online / ${stage.runsSinceLastProgress} runs without checklist progress`);
    }
    if (stage.recentFailuresCount > 0) facts.push(`${stage.recentFailuresCount} recent failures`);
  }
  const closedStages = context?.stagesCompletedSinceMilestoneProgress ?? 0;
  const threshold = context?.milestoneStallStagesThreshold ?? DEFAULT_AFFECT_CONFIG.milestoneStallStagesThreshold;
  if (closedStages >= Math.max(3, threshold - 1)) facts.push(milestoneStallFact(closedStages));
  const latest = context?.recentDrivers?.reduce<AffectDriver | undefined>(
    (previous, driver) => !previous || driver.at >= previous.at ? driver : previous, undefined,
  );
  if (latest) facts.push(latest.detail.replace(/\s+/g, " ").slice(0, 120));
  return facts.length ? mood + " — " + facts.join(", ") : mood;
}

export function computeNextReviewCooldownMs(config: AffectConfig, rand = Math.random): number {
  const range = config.reviewCooldownMaxMinutes - config.reviewCooldownMinMinutes;
  return (config.reviewCooldownMinMinutes + range * clamp01(rand())) * 60000;
}

export function evaluateAffectReview(state: AffectCognitionState): AffectReviewAssessment {
  const { vector, stage, reviewClock } = state;
  const cfg = resolveAffectConfig(state.config);
  const stalled = stage !== undefined && (stage.runsSinceLastProgress >= cfg.stallRuns ||
    stage.stalledOnlineMs >= cfg.stallOnlineMinutes * 60000);
  const cooldownElapsed = reviewClock === undefined || (
    reviewClock.totalOnlineMs - reviewClock.lastReviewOnlineMs >= reviewClock.cooldownOnlineMs &&
    reviewClock.totalRuns - reviewClock.lastReviewTotalRuns >= cfg.reviewCooldownRuns
  );
  const triggers: AffectReviewTrigger[] = [];
  const reasons: string[] = [];
  if (stage) {
    if (stalled && vector.frustration >= cfg.frustrationReviewThreshold) {
      triggers.push("frustration_stalled");
      reasons.push(`stalled with frustration ${vector.frustration.toFixed(2)}`);
    }
    if (stalled && vector.boredom >= cfg.boredomReviewThreshold) {
      triggers.push("boredom_stalled");
      reasons.push(`stalled with boredom ${vector.boredom.toFixed(2)}`);
    }
    if ((stage.stageOnlineMs >= cfg.overdueStageMinutes * 60000 || stage.stageRuns >= cfg.overdueStageRuns) &&
        (stage.pendingCount > 0 || stage.blockedCount > 0 || stage.checklistTotal === 0)) {
      triggers.push("stage_overdue");
      reasons.push(`stage overdue at ${Math.floor(stage.stageOnlineMs / 60000)}m online / ${stage.stageRuns} runs`);
    }
    if (stage.pendingCount === 0 && stage.blockedCount > 0 && stage.runsSinceLastProgress >= cfg.allBlockedRunsThreshold) {
      triggers.push("all_blocked");
      reasons.push(`all ${stage.blockedCount} remaining items blocked`);
    }
    if (stage.recentExecutionsCount >= cfg.recentFailureWindow && stage.recentFailuresCount >= cfg.recentFailureThreshold &&
        stage.runsSinceLastProgress >= cfg.recentFailureMinStallRuns) {
      triggers.push("repeated_failures");
      reasons.push(`${stage.recentFailuresCount} failures in ${stage.recentExecutionsCount} recent executions`);
    }
  }
  const closedStages = state.stagesCompletedSinceMilestoneProgress ?? 0;
  if (closedStages >= cfg.milestoneStallStagesThreshold) {
    triggers.push("milestone_stalled");
    reasons.push(milestoneStallFact(closedStages));
  }
  return {
    stalled, cooldownElapsed, reviewDue: cooldownElapsed && triggers.length > 0, triggers,
    labels: affectLabels(vector),
    summary: describeAffect(vector, { ...state, stalled, milestoneStallStagesThreshold: cfg.milestoneStallStagesThreshold }),
    ...(reasons.length ? { reason: reasons.join(", ") } : {}),
  };
}

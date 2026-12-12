import type {
  AffectCognitionState, AffectDriver, AffectEvent, AffectReviewAssessment, AffectReviewTrigger, AffectStageSnapshot,
  AffectConfig, AffectMode, AffectVector,
} from "@ludensagent/cognitive-resources/cognition/affect/types";

export const MINOR_SETBACK_FRUSTRATION_DELTA = 0.015;

export const DEFAULT_AFFECT_VECTOR = Object.freeze({
  energy: 0.9, boredom: 0.2, frustration: 0, satisfaction: 0.4, curiosity: 0.6,
});

export const DEFAULT_AFFECT_CONFIG: AffectConfig = Object.freeze({
  stallOnlineMinutes: 60,
  stallRuns: 100,
  milestoneStallStagesThreshold: 6,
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
  opts?: { readonly stalled?: boolean; readonly allBlocked?: boolean; readonly highFailureRate?: boolean },
): AffectVector {
  if (!Number.isFinite(onlineSeconds) || onlineSeconds <= 0) return clampVector(vector);
  const k = Math.min(1, onlineSeconds / 600);
  let { energy, boredom } = vector;
  if (mode === "working") {
    if (opts?.stalled) {
      energy -= onlineSeconds / 10800;
      boredom += onlineSeconds / 4800;
    } else if (opts?.highFailureRate) {
      energy -= onlineSeconds / 14400;
    } else if (energy < 0.75) {
      energy += (0.75 - energy) * k * 0.4;
    } else {
      energy = Math.max(0.75, energy - onlineSeconds / 21600);
    }
  } else {
    energy += onlineSeconds / 1800;
    boredom += onlineSeconds / (mode === "waiting" ? 1200 : -1200);
  }
  return clampVector({
    energy,
    boredom,
    frustration: opts?.stalled
      ? opts.allBlocked
        ? vector.frustration
        : vector.frustration * (1 - k * 0.15)
      : vector.frustration * (1 - k * 0.50),
    satisfaction: vector.satisfaction + (0.35 - vector.satisfaction) * k * 0.5,
    curiosity: vector.curiosity + (0.45 - vector.curiosity) * k * 0.8,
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
      if ((event.sameActionStreak ?? 0) >= 5) {
        boredom += opts?.stalled ? 0.03 : 0.015;
        if (opts?.stalled) frustration += 0.01;
      } else if (!opts?.stalled && !opts?.milestoneStalled) {
        boredom -= 0.01;
      }
      break;
    case "execution_failed":
      frustration += 0.012;
      satisfaction -= 0.005;
      break;
    case "repetition_detected":
      frustration += 0.02;
      boredom += 0.015;
      break;
    case "severe_setback":
      frustration += 0.10;
      satisfaction -= 0.08;
      energy -= 0.05;
      break;
    case "minor_setback":
      frustration += MINOR_SETBACK_FRUSTRATION_DELTA;
      break;
    case "novelty": {
      const strength = clamp01(event.strength ?? 1);
      curiosity += 0.08 * strength;
      boredom -= 0.06 * strength;
      satisfaction += 0.03 * strength;
      frustration -= 0.04 * strength;
      break;
    }
    case "stagnant_run":
      frustration += event.allBlocked ? 0.02 : 0.008;
      boredom += 0.015;
      break;
    case "checklist_progress":
      if (event.microStageChurn) {
        frustration -= 0.03;
        break;
      }
      energy += 0.05;
      satisfaction += 0.15;
      frustration -= 0.18;
      boredom -= 0.12;
      break;
    case "stage_completed":
      if (event.microStageChurn) {
        boredom += 0.08;
        frustration *= 0.95;
        break;
      }
      energy += 0.12;
      satisfaction += 0.22;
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
      if (event.fromStruggle) {
        frustration *= 0.65;
        energy += 0.10;
        boredom -= 0.15;
      } else if (event.prematureAbandon) {
        frustration *= 0.90;
      } else {
        frustration *= 0.65;
        boredom -= 0.05;
      }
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
  const lastReviewed = state.lastMilestoneReviewStages ?? 0;
  const milestoneDueByCount = lastReviewed === 0
    ? closedStages >= cfg.milestoneStallStagesThreshold
    : closedStages - lastReviewed >= cfg.milestoneStallStagesThreshold;
  const freshActiveStage = stage !== undefined && stage.horizon !== "project" &&
    stage.stageOnlineMs < 15 * 60_000 && stage.stageRuns < 10 && triggers.length === 0;
  if (milestoneDueByCount && !freshActiveStage) {
    triggers.push("milestone_stalled");
    reasons.push(milestoneStallFact(closedStages));
  }
  return {
    stalled, cooldownElapsed, reviewDue: cooldownElapsed && triggers.length > 0, triggers,
    labels: affectLabels(vector),
    summary: describeAffect(vector, { stage, recentDrivers: state.recentDrivers, stalled }),
    ...(reasons.length ? { reason: reasons.join(", ") } : {}),
  };
}

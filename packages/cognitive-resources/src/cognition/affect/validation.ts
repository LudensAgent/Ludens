import {
  assertKnownKeys, invalid, readArray, readNonEmptyString, readNonNegativeInteger,
  readNonNegativeNumber, readOneOf, readRecord,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import { DEFAULT_AFFECT_VECTOR, resolveAffectConfig } from "@ludensagent/cognitive-resources/cognition/affect/model";
import type {
  AffectCognitionState, AffectConfig, AffectDriver, AffectReviewClock, AffectStageHistoryEntry, AffectStageSnapshot, AffectVector,
} from "@ludensagent/cognitive-resources/cognition/affect/types";

function unitInterval(value: unknown, path: string) {
  const n = readNonNegativeNumber(value, path);
  if (n > 1) throw invalid(path, "must be at most 1");
  return n;
}

export function parseAffectVector(value: unknown, path = "vector"): AffectVector {
  const row = readRecord(value, path);
  assertKnownKeys(row, Object.keys(DEFAULT_AFFECT_VECTOR), path);
  return {
    energy: unitInterval(row.energy, `${path}.energy`),
    boredom: unitInterval(row.boredom, `${path}.boredom`),
    frustration: unitInterval(row.frustration, `${path}.frustration`),
    satisfaction: unitInterval(row.satisfaction, `${path}.satisfaction`),
    curiosity: unitInterval(row.curiosity, `${path}.curiosity`),
  };
}

const configReaders = {
  stallOnlineMinutes: readNonNegativeNumber,
  stallRuns: readNonNegativeInteger,
  milestoneStallStagesThreshold(value, path) {
    const threshold = readNonNegativeInteger(value, path);
    if (threshold === 0) throw invalid(path, "must be a positive safe integer");
    return threshold;
  },
  frustrationReviewThreshold: unitInterval,
  boredomReviewThreshold: unitInterval,
  reviewCooldownMinMinutes: readNonNegativeNumber,
  reviewCooldownMaxMinutes: readNonNegativeNumber,
  reviewCooldownRuns: readNonNegativeInteger,
  overdueStageMinutes: readNonNegativeNumber,
  overdueStageRuns: readNonNegativeInteger,
  allBlockedRunsThreshold: readNonNegativeInteger,
  recentFailureWindow: readNonNegativeInteger,
  recentFailureThreshold: readNonNegativeInteger,
  recentFailureMinStallRuns: readNonNegativeInteger,
} satisfies Record<keyof AffectConfig, typeof readNonNegativeNumber>;

export function parseAffectConfig(value: unknown, path = "config"): Partial<AffectConfig> {
  const row = readRecord(value, path);
  assertKnownKeys(row, Object.keys(configReaders), path);
  const result: Partial<AffectConfig> = Object.fromEntries(Object.entries(row).map(([key, entry]) => [
    key, configReaders[key as keyof AffectConfig](entry, `${path}.${key}`),
  ]));
  const resolved = resolveAffectConfig(result);
  if (resolved.reviewCooldownMaxMinutes < resolved.reviewCooldownMinMinutes) {
    throw invalid(`${path}.reviewCooldownMaxMinutes`, "must be at least the minimum cooldown");
  }
  return result;
}

function parseStage(value: unknown, path: string): AffectStageSnapshot {
  const row = readRecord(value, path);
  assertKnownKeys(row, [
    "workspaceId", "horizon", "goal", "stageOnlineMs", "stageRuns", "stalledOnlineMs", "runsSinceLastProgress",
    "checklistDone", "checklistTotal", "pendingCount", "blockedCount", "recentExecutionsCount", "recentFailuresCount",
  ], path);
  return {
    ...(row.workspaceId === undefined ? {} : { workspaceId: readNonEmptyString(row.workspaceId, `${path}.workspaceId`) }),
    ...(row.horizon === undefined ? {} : { horizon: readOneOf(row.horizon, ["project", "stage"] as const, `${path}.horizon`) }),
    ...(row.goal === undefined ? {} : { goal: readNonEmptyString(row.goal, `${path}.goal`) }),
    stageOnlineMs: readNonNegativeNumber(row.stageOnlineMs, `${path}.stageOnlineMs`),
    stageRuns: readNonNegativeInteger(row.stageRuns, `${path}.stageRuns`),
    stalledOnlineMs: readNonNegativeNumber(row.stalledOnlineMs, `${path}.stalledOnlineMs`),
    runsSinceLastProgress: readNonNegativeInteger(row.runsSinceLastProgress, `${path}.runsSinceLastProgress`),
    checklistDone: readNonNegativeInteger(row.checklistDone, `${path}.checklistDone`),
    checklistTotal: readNonNegativeInteger(row.checklistTotal, `${path}.checklistTotal`),
    pendingCount: readNonNegativeInteger(row.pendingCount, `${path}.pendingCount`),
    blockedCount: readNonNegativeInteger(row.blockedCount, `${path}.blockedCount`),
    recentExecutionsCount: readNonNegativeInteger(row.recentExecutionsCount, `${path}.recentExecutionsCount`),
    recentFailuresCount: readNonNegativeInteger(row.recentFailuresCount, `${path}.recentFailuresCount`),
  };
}

function parseHistory(value: unknown, path: string): AffectStageHistoryEntry {
  const row = readRecord(value, path);
  assertKnownKeys(row, ["goal", "horizon", "onlineMinutes", "runs", "outcome", "checklistDone", "checklistTotal", "endedAt"], path);
  return {
    goal: readNonEmptyString(row.goal, `${path}.goal`),
    ...(row.horizon === undefined ? {} : { horizon: readOneOf(row.horizon, ["project", "stage"] as const, `${path}.horizon`) }),
    outcome: readOneOf(row.outcome, ["completed", "suspended", "switched", "abandoned"], `${path}.outcome`),
    onlineMinutes: readNonNegativeNumber(row.onlineMinutes, `${path}.onlineMinutes`),
    runs: readNonNegativeInteger(row.runs, `${path}.runs`),
    checklistDone: readNonNegativeInteger(row.checklistDone, `${path}.checklistDone`),
    checklistTotal: readNonNegativeInteger(row.checklistTotal, `${path}.checklistTotal`),
    endedAt: readNonNegativeNumber(row.endedAt, `${path}.endedAt`),
  };
}

function parseDriver(value: unknown, path: string): AffectDriver {
  const row = readRecord(value, path);
  assertKnownKeys(row, ["kind", "detail", "at"], path);
  return {
    kind: readNonEmptyString(row.kind, `${path}.kind`),
    detail: readNonEmptyString(row.detail, `${path}.detail`),
    at: readNonNegativeNumber(row.at, `${path}.at`),
  };
}

function parseClock(value: unknown, path: string): AffectReviewClock {
  const row = readRecord(value, path);
  assertKnownKeys(row, ["lastReviewOnlineMs", "lastReviewTotalRuns", "cooldownOnlineMs", "totalOnlineMs", "totalRuns"], path);
  return {
    lastReviewOnlineMs: readNonNegativeNumber(row.lastReviewOnlineMs, `${path}.lastReviewOnlineMs`),
    lastReviewTotalRuns: readNonNegativeInteger(row.lastReviewTotalRuns, `${path}.lastReviewTotalRuns`),
    cooldownOnlineMs: readNonNegativeNumber(row.cooldownOnlineMs, `${path}.cooldownOnlineMs`),
    totalOnlineMs: readNonNegativeNumber(row.totalOnlineMs, `${path}.totalOnlineMs`),
    totalRuns: readNonNegativeInteger(row.totalRuns, `${path}.totalRuns`),
  };
}

export function parseAffectCognitionState(value: unknown, path = "affect"): AffectCognitionState {
  const row = readRecord(value, path);
  assertKnownKeys(row, [
    "vector", "config", "stage", "stagesCompletedSinceMilestoneProgress", "lastMilestoneReviewStages",
    "recentStages", "recentDrivers", "reviewClock", "now",
  ], path);
  return {
    vector: parseAffectVector(row.vector, `${path}.vector`),
    ...(row.config === undefined ? {} : { config: parseAffectConfig(row.config, `${path}.config`) }),
    ...(row.stage === undefined ? {} : { stage: parseStage(row.stage, `${path}.stage`) }),
    ...(row.stagesCompletedSinceMilestoneProgress === undefined ? {} : {
      stagesCompletedSinceMilestoneProgress: readNonNegativeInteger(
        row.stagesCompletedSinceMilestoneProgress, `${path}.stagesCompletedSinceMilestoneProgress`,
      ),
    }),
    ...(row.lastMilestoneReviewStages === undefined ? {} : {
      lastMilestoneReviewStages: readNonNegativeInteger(row.lastMilestoneReviewStages, `${path}.lastMilestoneReviewStages`),
    }),
    ...(row.reviewClock === undefined ? {} : { reviewClock: parseClock(row.reviewClock, `${path}.reviewClock`) }),
    ...(row.now === undefined ? {} : { now: readNonNegativeNumber(row.now, `${path}.now`) }),
    ...(row.recentStages === undefined ? {} : { recentStages: readArray(row.recentStages, `${path}.recentStages`)
      .map((entry, i) => parseHistory(entry, `${path}.recentStages[${i}]`)) }),
    ...(row.recentDrivers === undefined ? {} : { recentDrivers: readArray(row.recentDrivers, `${path}.recentDrivers`)
      .map((entry, i) => parseDriver(entry, `${path}.recentDrivers[${i}]`)) }),
  };
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { createAffectCognitionModule, createCognitiveRegistry, DEFAULT_COGNITIVE_BUDGET } from "@ludens/cognitive-resources/cognition";
import * as affect from "@ludens/cognitive-resources/cognition/affect";

const middle = Object.freeze({ energy: 0.5, boredom: 0.5, frustration: 0.5, satisfaction: 0.5, curiosity: 0.5 });

function expectVector(actual: affect.AffectVector, expected: readonly number[], label: string) {
  const keys = ["energy", "boredom", "frustration", "satisfaction", "curiosity"] as const;
  keys.forEach((key, i) => assert.ok(Math.abs(actual[key] - expected[i]!) < 1e-9, [label, key, actual[key], expected[i]].join(" ")));
}

test("online relaxation follows the supplied activity and progress facts", () => {
  for (const [mode, opts, expected] of [
    ["working", {}, [0.495, 0.50375, 0.464, 0.47975, 0.5]],
    ["working", { stalled: true }, [0.495, 0.51125, 0.5225, 0.47975, 0.5]],
    ["working", { stalled: true, allBlocked: true }, [0.495, 0.51125, 0.545, 0.47975, 0.5]],
    ["waiting", {}, [0.56, 0.545, 0.464, 0.47975, 0.5]],
    ["idle", {}, [0.56, 0.455, 0.464, 0.47975, 0.5]],
  ] as const) expectVector(affect.relaxAffect(middle, 54, mode, opts), expected, mode + JSON.stringify(opts));
  for (const dt of [0, -1, NaN, Infinity]) {
    expectVector(affect.relaxAffect({ ...middle, energy: Infinity, boredom: -1, curiosity: 2 }, dt, "working"),
      [0, 0, 0.5, 0.5, 1], String(dt));
  }
  expectVector(affect.relaxAffect({ ...middle, curiosity: 1 }, 10800, "working"), [0, 1, 0.1, 0.275, 0.85], "long online interval");
});

test("events change only their specified dimensions", () => {
  const cases: readonly [affect.AffectEvent, boolean, readonly number[]][] = [
    [{ type: "execution_completed" }, false, [0.5, 0.49, 0.48, 0.5, 0.5]],
    [{ type: "execution_completed", sameActionStreak: 5 }, false, [0.5, 0.49, 0.48, 0.5, 0.5]],
    [{ type: "execution_completed", sameActionStreak: 5 }, true, [0.5, 0.5, 0.5, 0.5, 0.5]],
    [{ type: "execution_completed", sameActionStreak: 6 }, false, [0.5, 0.51, 0.48, 0.5, 0.5]],
    [{ type: "execution_completed", sameActionStreak: 6 }, true, [0.5, 0.53, 0.52, 0.5, 0.5]],
    [{ type: "execution_failed" }, false, [0.5, 0.5, 0.515, 0.495, 0.5]],
    [{ type: "repetition_detected" }, false, [0.5, 0.515, 0.52, 0.5, 0.5]],
    [{ type: "severe_setback" }, false, [0.44, 0.5, 0.68, 0.38, 0.5]],
    [{ type: "minor_setback" }, false, [0.48, 0.5, 0.54, 0.5, 0.5]],
    [{ type: "novelty" }, false, [0.5, 0.32, 0.5, 0.54, 0.65]],
    [{ type: "novelty", strength: 0.5 }, false, [0.5, 0.41, 0.5, 0.52, 0.575]],
    [{ type: "novelty", strength: -1 }, false, [0.5, 0.5, 0.5, 0.5, 0.5]],
    [{ type: "stagnant_run" }, true, [0.5, 0.515, 0.515, 0.5, 0.5]],
    [{ type: "stagnant_run", allBlocked: true }, true, [0.5, 0.515, 0.54, 0.5, 0.5]],
    [{ type: "checklist_progress" }, false, [0.58, 0.38, 0.3, 0.65, 0.5]],
    [{ type: "checklist_progress", microStageChurn: true }, false, [0.5, 0.5, 0.47, 0.5, 0.5]],
    [{ type: "stage_completed" }, false, [0.65, 0.30, 0.25, 0.75, 0.5]],
    [{ type: "stage_completed", microStageChurn: true }, false, [0.5, 0.58, 0.475, 0.5, 0.5]],
    [{ type: "milestone_completed" }, false, [0.70, 0.25, 0.5, 0.8, 0.6]],
    [{ type: "stage_switched" }, true, [0.5, 0.52, 0.45, 0.5, 0.5]],
  ];
  for (const [event, stalled, expected] of cases) {
    expectVector(affect.applyAffectEvent(middle, event, stalled ? { stalled } : undefined), expected, JSON.stringify({ event, stalled }));
  }
  expectVector(
    affect.applyAffectEvent(middle, { type: "execution_completed", sameActionStreak: 1 }, { milestoneStalled: true }),
    [0.5, 0.5, 0.48, 0.5, 0.5],
    "execution_completed preserves boredom while milestone-stalled",
  );
  expectVector(
    affect.applyAffectEvent(middle, { type: "execution_completed", sameActionStreak: 6 }, { milestoneStalled: true }),
    [0.5, 0.51, 0.48, 0.5, 0.5],
    "sameActionStreak still raises boredom while milestone-stalled",
  );
});

const vector = affect.DEFAULT_AFFECT_VECTOR;
const stage: affect.AffectStageSnapshot = {
  stageOnlineMs: 0, stageRuns: 0, stalledOnlineMs: 0, runsSinceLastProgress: 0,
  checklistDone: 0, checklistTotal: 1, pendingCount: 1, blockedCount: 0,
  recentExecutionsCount: 0, recentFailuresCount: 0,
};
const clock: affect.AffectReviewClock = {
  lastReviewOnlineMs: 100, totalOnlineMs: 2_700_100, cooldownOnlineMs: 2_700_000,
  lastReviewTotalRuns: 10, totalRuns: 50,
};

test("affect attribution includes the observed intensity and supplied stage facts", () => {
  assert.deepEqual(affect.affectLabels(vector), ["steady"]);
  assert.equal(affect.describeAffect(vector), "steady");
  const signals = { energy: 0.24, boredom: 0.75, frustration: 0.75, satisfaction: 0.65, curiosity: 0.7 };
  assert.deepEqual(affect.affectLabels(signals), ["frustrated", "bored", "fatigued", "satisfied", "curious"]);
  assert.deepEqual(affect.affectLabels({ ...vector, energy: 0.25, boredom: 0.55, frustration: 0.50, satisfaction: 0.14 }),
    ["mildly_frustrated", "restless", "tired", "discouraged"]);
  assert.deepEqual(affect.affectLabels({ ...vector, frustration: 0.499, boredom: 0.549 }), ["steady"]);
  assert.deepEqual(affect.affectLabels({ ...vector, frustration: 0.749, boredom: 0.749 }), ["mildly_frustrated", "restless"]);
  const summary = affect.describeAffect(signals, { stage: { ...stage, stalledOnlineMs: 1320000, runsSinceLastProgress: 9,
    recentFailuresCount: 4, recentExecutionsCount: 5 }, recentDrivers: [{ kind: "setback", detail: "observed\ndisruption", at: 2 }] });
  for (const fact of ["frustrated (0.75)", "4 recent failures", "observed disruption"]) assert.ok(summary.includes(fact), fact);
  assert.doesNotMatch(summary, /[\r\n]|without checklist progress/);
});

test("affect summaries report progress delays on stalls or when all remaining items are blocked", () => {
  for (const [name, fields, stalled, expected] of [
    ["first run", { runsSinceLastProgress: 1 }, undefined, "steady"],
    ["below both defaults", { runsSinceLastProgress: 99, stalledOnlineMs: 3_599_999 }, undefined, "steady"],
    ["default run threshold", { runsSinceLastProgress: 100 }, undefined, "steady — 0m online / 100 runs without checklist progress"],
    ["default online threshold", { stalledOnlineMs: 3_600_000 }, undefined, "steady — 60m online / 0 runs without checklist progress"],
    ["explicit stall", { runsSinceLastProgress: 2 }, true, "steady — 0m online / 2 runs without checklist progress"],
    ["explicit non-stall", { runsSinceLastProgress: 100, stalledOnlineMs: 3_600_000 }, false, "steady"],
    ["all blocked before stalling", { pendingCount: 0, blockedCount: 1, runsSinceLastProgress: 1 }, false,
      "steady — 0m online / 1 runs without checklist progress"],
    ["blocked with pending items", { blockedCount: 1, runsSinceLastProgress: 1 }, undefined, "steady"],
  ] as const) {
    assert.equal(affect.describeAffect(vector, { stage: { ...stage, ...fields }, ...(stalled !== undefined && { stalled }) }), expected, name);
  }
  for (const [name, stallRuns, runsSinceLastProgress, expected] of [
    ["lower configured threshold", 2, 2, "steady — 0m online / 2 runs without checklist progress"],
    ["higher configured threshold", 110, 100, "steady"],
  ] as const) {
    assert.equal(affect.evaluateAffectReview({
      vector, stage: { ...stage, runsSinceLastProgress }, config: { stallRuns },
    }).summary, expected, name);
  }
});

test("affect summaries surface the milestone count one stage before review, after at least three closures", () => {
  for (const [name, count, config, expected] of [
    ["below default", 3, {}, "steady"],
    ["approaching default", 4, {}, "steady — 4 stages closed without milestone progress"],
    ["below configured threshold", 6, { milestoneStallStagesThreshold: 8 }, "steady"],
    ["approaching configured threshold", 7, { milestoneStallStagesThreshold: 8 }, "steady — 7 stages closed without milestone progress"],
    ["below minimum count", 2, { milestoneStallStagesThreshold: 2 }, "steady"],
    ["minimum count reached", 3, { milestoneStallStagesThreshold: 2 }, "steady — 3 stages closed without milestone progress"],
  ] as const) {
    const progress = { stagesCompletedSinceMilestoneProgress: count };
    assert.equal(affect.describeAffect(vector, { ...progress, ...config }), expected, name);
    assert.equal(affect.evaluateAffectReview({ vector, ...progress, config }).summary, expected, name);
  }
});

test("review triggers use supplied stage facts at exact thresholds", () => {
  const high = { ...vector, frustration: 0.85, boredom: 0.85 };
  const cases: readonly [string, Partial<affect.AffectStageSnapshot> | undefined, readonly affect.AffectReviewTrigger[]][] = [
    ["no stage", undefined, []],
    ["below stalls and overdue", { stageRuns: 119, stageOnlineMs: 5_399_999, stalledOnlineMs: 3_599_999, runsSinceLastProgress: 99 }, []],
    ["legacy project stalls in runs", { horizon: "project", runsSinceLastProgress: 100 }, ["frustration_stalled", "boredom_stalled"]],
    ["stage stalls online", { horizon: "stage", stalledOnlineMs: 3_600_000 }, ["frustration_stalled", "boredom_stalled"]],
    ["unresolved pending", { stageOnlineMs: 5_400_000 }, ["stage_overdue"]],
    ["unresolved blocked", { stageRuns: 120, pendingCount: 0, blockedCount: 1 }, ["stage_overdue"]],
    ["empty checklist", { stageRuns: 120, pendingCount: 0, checklistTotal: 0 }, ["stage_overdue"]],
    ["resolved", { stageRuns: 120, pendingCount: 0, checklistDone: 1 }, []],
    ["blocked for five runs", { pendingCount: 0, blockedCount: 1, runsSinceLastProgress: 5 }, []],
    ["all blocked", { pendingCount: 0, blockedCount: 1, runsSinceLastProgress: 6 }, ["all_blocked"]],
    ["short failure window", { recentFailuresCount: 12, recentExecutionsCount: 15, runsSinceLastProgress: 30 }, []],
    ["too few failures", { recentFailuresCount: 11, recentExecutionsCount: 16, runsSinceLastProgress: 30 }, []],
    ["recent progress", { recentFailuresCount: 12, recentExecutionsCount: 16, runsSinceLastProgress: 29 }, []],
    ["repeated failures", { recentFailuresCount: 12, recentExecutionsCount: 16, runsSinceLastProgress: 30 }, ["repeated_failures"]],
  ];
  for (const [name, fields, expected] of cases) {
    const result = affect.evaluateAffectReview({ vector: high, stage: fields && { ...stage, ...fields } });
    assert.deepEqual(result.triggers, expected, name);
    assert.equal(result.reviewDue, expected.length > 0, name);
    assert.equal(Boolean(result.reason), expected.length > 0, name);
  }
  for (const [frustration, boredom, expected] of [
    [0.849, 0.85, ["boredom_stalled"]],
    [0.85, 0.849, ["frustration_stalled"]],
  ] as const) {
    const result = affect.evaluateAffectReview({ vector: { ...vector, frustration, boredom }, stage: { ...stage, runsSinceLastProgress: 100 } });
    assert.deepEqual(result.triggers, expected, `frustration ${frustration}, boredom ${boredom}`);
  }
  for (const [name, totalOnlineMs, totalRuns, due] of [
    ["time and runs elapsed", 2_700_100, 50, true],
    ["one millisecond short", 2_700_099, 50, false],
    ["one run short", 2_700_100, 49, false],
  ] as const) {
    const result = affect.evaluateAffectReview({ vector: high, config: { stallRuns: 1 }, stage: { ...stage, runsSinceLastProgress: 1 },
      reviewClock: { ...clock, totalOnlineMs, totalRuns }, now: 999999999999 });
    assert.equal(result.stalled, true, name);
    assert.equal(result.cooldownElapsed, due, name);
    assert.equal(result.reviewDue, due, name);
    assert.deepEqual(result.triggers, ["frustration_stalled", "boredom_stalled"], name);
  }
});

test("milestone reviews use completed stages across stage switches and respect both cooldown clocks", () => {
  for (const [name, count, config, reviewClock, triggered, due] of [
    ["below default", 4, {}, clock, false, false],
    ["at default with no active stage", 5, {}, clock, true, true],
    ["one online millisecond short", 5, {}, { ...clock, totalOnlineMs: 2_700_099 }, true, false],
    ["one active run short", 74, {}, { ...clock, totalRuns: 49 }, true, false],
    ["lower configured threshold", 2, { milestoneStallStagesThreshold: 2 }, clock, true, true],
    ["higher configured threshold", 5, { milestoneStallStagesThreshold: 6 }, clock, false, false],
  ] as const) {
    const result = affect.evaluateAffectReview({ vector, stagesCompletedSinceMilestoneProgress: count, config, reviewClock });
    assert.deepEqual(result.triggers, triggered ? ["milestone_stalled"] : [], name);
    assert.equal(result.reason, triggered ? `${count} stages closed without milestone progress` : undefined, name);
    assert.equal(result.reviewDue, due, name);
    assert.equal(result.stalled, false, name);
  }
});

test("cooldown samples the configured interval", () => {
  for (const [sample, ms] of [[-1, 2_700_000], [0.5, 3_150_000], [1.1, 3_600_000], [NaN, 2_700_000]] as const) {
    assert.equal(affect.computeNextReviewCooldownMs(affect.resolveAffectConfig(), () => sample), ms, String(sample));
  }
  const actual = affect.computeNextReviewCooldownMs(affect.DEFAULT_AFFECT_CONFIG);
  assert.ok(actual >= 2_700_000 && actual <= 3_600_000);
});

const history = { goal: "Survey", horizon: "project", onlineMinutes: 2.5, runs: 3, outcome: "suspended",
  checklistDone: 1, checklistTotal: 2, endedAt: 123 } as const;
const driver = { kind: "observation", detail: "new finding", at: 120 };
const full = { vector, stage: { ...stage, goal: "Observe", horizon: "stage", workspaceId: "a" }, recentStages: [history],
  recentDrivers: [driver], reviewClock: clock, config: { stallRuns: 3 }, now: 123 } as const;

test("boundary parsers preserve supplied facts and reject malformed nested input at its path", () => {
  assert.deepEqual(affect.parseAffectVector(vector), vector);
  assert.deepEqual(affect.parseAffectConfig(affect.DEFAULT_AFFECT_CONFIG), affect.DEFAULT_AFFECT_CONFIG);
  assert.deepEqual(affect.parseAffectCognitionState(full), full);
  assert.deepEqual(affect.parseAffectCognitionState({ vector }), { vector });
  assert.equal(affect.resolveAffectConfig(full.config).milestoneStallStagesThreshold, 5, "legacy config");
  for (const [count, threshold] of [[0, 1], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]] as const) {
    const state = { ...full, stagesCompletedSinceMilestoneProgress: count, config: { milestoneStallStagesThreshold: threshold } };
    assert.deepEqual(affect.parseAffectCognitionState(state), state, `count ${count}, threshold ${threshold}`);
  }
  const { horizon, ...unscoped } = history;
  assert.deepEqual(affect.parseAffectCognitionState({ vector, stage, recentStages: [unscoped] }).recentStages, [unscoped]);
  for (const [name, patch, error] of [
    ["unknown state key", { offlineMs: 100 }, /offlineMs/],
    ["missing vector", { vector: undefined }, /vector/],
    ["nonfinite dimension", { vector: { ...vector, boredom: NaN } }, /vector.boredom/],
    ["excess dimension", { vector: { ...vector, energy: 1.1 } }, /vector.energy/],
    ["unknown dimension", { vector: { ...vector, mood: 0.2 } }, /vector.mood/],
    ["unknown config", { config: { wait: 5 } }, /config.wait/],
    ["fractional run", { config: { stallRuns: 1.2 } }, /config.stallRuns/],
    ["negative stage count", { stagesCompletedSinceMilestoneProgress: -1 }, /affect\.stagesCompletedSinceMilestoneProgress/],
    ["fractional stage count", { stagesCompletedSinceMilestoneProgress: 1.5 }, /affect\.stagesCompletedSinceMilestoneProgress/],
    ["unsafe stage count", { stagesCompletedSinceMilestoneProgress: 2 ** 53 }, /affect\.stagesCompletedSinceMilestoneProgress/],
    ["zero stage threshold", { config: { milestoneStallStagesThreshold: 0 } }, /config\.milestoneStallStagesThreshold/],
    ["fractional stage threshold", { config: { milestoneStallStagesThreshold: 1.5 } }, /config\.milestoneStallStagesThreshold/],
    ["unsafe stage threshold", { config: { milestoneStallStagesThreshold: 2 ** 53 } }, /config\.milestoneStallStagesThreshold/],
    ["invalid threshold", { config: { boredomReviewThreshold: 2 } }, /config.boredomReviewThreshold/],
    ["inverted cooldown", { config: { reviewCooldownMinMinutes: 61 } }, /reviewCooldownMaxMinutes/],
    ["bad horizon", { stage: { ...stage, horizon: "other" } }, /stage.horizon/],
    ["negative stage duration", { stage: { ...stage, stageOnlineMs: -1 } }, /stage.stageOnlineMs/],
    ["unsupported stage key", { stage: { ...stage, mode: "idle" } }, /stage.mode/],
    ["invalid outcome", { recentStages: [{ ...history, outcome: "unknown" }] }, /recentStages\[0\].outcome/],
    ["bad driver", { recentDrivers: [{ ...driver, detail: "" }] }, /recentDrivers\[0\].detail/],
    ["bad clock", { reviewClock: { ...clock, totalRuns: 1.5 } }, /reviewClock.totalRuns/],
    ["bad timestamp", { now: Infinity }, /now/],
    ["sparse history", { recentStages: Array(1) }, /recentStages/],
  ] as const) assert.throws(() => affect.parseAffectCognitionState({ vector, ...patch }), error, name);
});

test("registry transports affect evidence, bounds context and reports unavailable input", async () => {
  const context = { scope: { type: "global" as const } };
  const request = { context, topic: "stage-review" };
  const subject = { kind: "project" as const, projectId: "a" };
  let supplied: affect.AffectCognitionState | undefined = {
    ...full, vector: { ...vector, frustration: 0.85 }, stage: { ...full.stage, runsSinceLastProgress: 6 },
  };
  const module = createAffectCognitionModule({ readState: () => supplied });
  assert.deepEqual(module.descriptor, { id: "affect", version: "1.0.0", purposes: ["affect", "stage-review", "project"] });
  const registry = createCognitiveRegistry({ scope: context.scope });
  registry.register(module);
  await registry.initialize("affect");
  registry.activate("affect");

  const contribution = await registry.contributeContext(request);
  assert.deepEqual(contribution.states.map(row => row.status), ["review_due"]);
  assert.match(contribution.summary, /frustrated/);
  assert.deepEqual(contribution.followUp, []);
  const limited = await module.contributeContext({ ...request, budget: { ...DEFAULT_COGNITIVE_BUDGET, maxCandidates: 1 } });
  assert.equal(limited.findings.length, 1);
  assert.equal(limited.diagnostics?.truncated, true);

  const result = await registry.evaluate({ context, subject });
  assert.equal(result.status, "complete");
  const envelope = result.domainResults?.[0]?.result;
  assert.equal(envelope?.kind, "affect");
  assert.equal(envelope.value.reviewDue, true);
  assert.deepEqual(envelope.value.triggers, ["frustration_stalled"]);
  assert.deepEqual(envelope.value.stage, supplied.stage);
  assert.deepEqual(envelope.value.recentStages, [history]);
  assert.deepEqual(envelope.value.recentDrivers, [driver]);
  assert.equal(Object.isFrozen(supplied.stage), false);

  supplied = { vector };
  const steady = await module.evaluate({ context, subject });
  assert.equal(steady.domainResults?.kind, "affect");
  assert.deepEqual(steady.domainResults.value.recentDrivers, []);
  assert.deepEqual(steady.domainResults.value.recentStages, []);
  assert.deepEqual(steady.findings, []);
  assert.equal((await module.contributeContext(request)).state?.status, "steady");

  supplied = undefined;
  registry.retain("affect");
  const missing = await registry.contributeContext(request);
  assert.equal(missing.modules[0]?.status, "ok");
  assert.match(missing.summary, /Affect state is unavailable/);
  assert.equal(missing.diagnostics.issues[0]?.code, "state_unavailable");
  assert.equal(missing.diagnostics.completeness, "partial");
  assert.deepEqual(missing.states, []);
  assert.deepEqual(missing.findings, []);
  const unknown = await registry.evaluate({ context, subject });
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.domainResults, undefined);
  assert.equal(unknown.confidence.kind, "unknown");
  assert.equal(unknown.diagnostics?.completeness, "partial");
  await registry.dispose();
  assert.equal(registry.status("affect")?.status, "released");
});

test("unexpired review signals and driver attribution stay factual", async () => {
  const module = affect.createAffectCognitionModule({
    id: "session-affect", version: "2.0",
    readState: () => ({
      vector: { ...vector, frustration: 0.9 },
      stage: { ...stage, runsSinceLastProgress: 100 },
      recentDrivers: [{ ...driver, at: 10, detail: "earlier" }, { ...driver, at: 20, detail: "latest" }, { ...driver, at: 5, detail: "oldest" }],
      reviewClock: { ...clock, totalRuns: 49 },
    }),
  });
  const result = await module.evaluate({ context: { scope: { type: "global" } }, subject: { kind: "project", projectId: "a" } });
  assert.deepEqual(module.descriptor, { id: "session-affect", version: "2.0", purposes: ["affect", "stage-review", "project"] });
  assert.match(result.findings[0]!.summary, /cooldown active/i);
  assert.match(result.summary, /latest/);
  assert.equal(result.domainResults?.kind, "affect");
  assert.equal(result.domainResults.value.reviewDue, false);
});

test("omitted overrides retain defaults, including an explicitly undefined optional field", () => {
  assert.equal(affect.resolveAffectConfig({ stallRuns: undefined }).stallRuns, 100);
  assert.deepEqual(affect.DEFAULT_AFFECT_VECTOR, { energy: 0.9, boredom: 0.2, frustration: 0, satisfaction: 0.4, curiosity: 0.6 });
  assert.ok(Object.isFrozen(affect.DEFAULT_AFFECT_VECTOR));
  assert.ok(Object.isFrozen(affect.DEFAULT_AFFECT_CONFIG));
});

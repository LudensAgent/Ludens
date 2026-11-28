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
    [{ type: "execution_failed" }, false, [0.5, 0.5, 0.54, 0.49, 0.5]],
    [{ type: "repetition_detected" }, false, [0.5, 0.53, 0.54, 0.5, 0.5]],
    [{ type: "severe_setback" }, false, [0.4, 0.5, 0.8, 0.3, 0.5]],
    [{ type: "minor_setback" }, false, [0.46, 0.5, 0.58, 0.5, 0.5]],
    [{ type: "novelty" }, false, [0.5, 0.32, 0.5, 0.54, 0.65]],
    [{ type: "novelty", strength: 0.5 }, false, [0.5, 0.41, 0.5, 0.52, 0.575]],
    [{ type: "novelty", strength: -1 }, false, [0.5, 0.5, 0.5, 0.5, 0.5]],
    [{ type: "stagnant_run" }, true, [0.5, 0.54, 0.55, 0.5, 0.5]],
    [{ type: "stagnant_run", allBlocked: true }, true, [0.5, 0.54, 0.6, 0.5, 0.5]],
    [{ type: "checklist_progress" }, false, [0.58, 0.38, 0.3, 0.65, 0.5]],
    [{ type: "checklist_progress", microStageChurn: true }, false, [0.52, 0.47, 0.45, 0.5375, 0.5]],
    [{ type: "stage_completed" }, false, [0.65, 0.30, 0.25, 0.75, 0.5]],
    [{ type: "stage_completed", microStageChurn: true }, false, [0.5375, 0.45, 0.4375, 0.5625, 0.5]],
    [{ type: "milestone_completed" }, false, [0.70, 0.25, 0.5, 0.8, 0.6]],
    [{ type: "stage_switched" }, true, [0.5, 0.52, 0.45, 0.5, 0.5]],
  ];
  for (const [event, stalled, expected] of cases) {
    expectVector(affect.applyAffectEvent(middle, event, stalled ? { stalled } : undefined), expected, JSON.stringify({ event, stalled }));
  }
});

const vector = affect.DEFAULT_AFFECT_VECTOR;
const stage: affect.AffectStageSnapshot = {
  stageOnlineMs: 0, stageRuns: 0, stalledOnlineMs: 0, runsSinceLastProgress: 0,
  checklistDone: 0, checklistTotal: 1, pendingCount: 1, blockedCount: 0,
  recentExecutionsCount: 0, recentFailuresCount: 0,
};
const clock: affect.AffectReviewClock = {
  lastReviewOnlineMs: 100, totalOnlineMs: 60100, cooldownOnlineMs: 60000,
  lastReviewTotalRuns: 10, totalRuns: 18,
};

test("affect attribution includes the observed intensity and supplied stage facts", () => {
  assert.deepEqual(affect.affectLabels(vector), ["steady"]);
  assert.equal(affect.describeAffect(vector), "steady");
  const signals = { energy: 0.24, boredom: 0.65, frustration: 0.65, satisfaction: 0.65, curiosity: 0.7 };
  assert.deepEqual(affect.affectLabels(signals), ["frustrated", "bored", "fatigued", "satisfied", "curious"]);
  assert.deepEqual(affect.affectLabels({ ...vector, energy: 0.25, boredom: 0.45, frustration: 0.35, satisfaction: 0.14 }),
    ["mildly_frustrated", "restless", "tired", "discouraged"]);
  const summary = affect.describeAffect(signals, { stage: { ...stage, stalledOnlineMs: 1320000, runsSinceLastProgress: 9,
    recentFailuresCount: 4, recentExecutionsCount: 5 }, recentDrivers: [{ kind: "setback", detail: "observed\ndisruption", at: 2 }] });
  for (const fact of ["frustrated (0.65)", "22m online", "9 runs", "4 recent failures", "observed disruption"]) assert.ok(summary.includes(fact), fact);
  assert.doesNotMatch(summary, /[\r\n]/);
});

test("review triggers use supplied stage facts at exact thresholds", () => {
  const high = { ...vector, frustration: 0.65, boredom: 0.75 };
  const cases: readonly [string, Partial<affect.AffectStageSnapshot> | undefined, readonly affect.AffectReviewTrigger[]][] = [
    ["no stage", undefined, []],
    ["below thresholds", { stageRuns: 24, runsSinceLastProgress: 11, recentFailuresCount: 4, recentExecutionsCount: 10 }, []],
    ["legacy project stalls in runs", { horizon: "project", runsSinceLastProgress: 12 }, ["frustration_stalled", "boredom_stalled"]],
    ["stage stalls online", { horizon: "stage", stalledOnlineMs: 900000 }, ["frustration_stalled", "boredom_stalled"]],
    ["unresolved pending", { stageOnlineMs: 2700000 }, ["stage_overdue"]],
    ["unresolved blocked", { stageRuns: 25, pendingCount: 0, blockedCount: 1 }, ["stage_overdue"]],
    ["empty checklist", { stageRuns: 25, pendingCount: 0, checklistTotal: 0 }, ["stage_overdue"]],
    ["resolved", { stageRuns: 25, pendingCount: 0, checklistDone: 1 }, []],
    ["all blocked", { pendingCount: 0, blockedCount: 1, runsSinceLastProgress: 2 }, ["all_blocked"]],
    ["short failure window", { recentFailuresCount: 5, recentExecutionsCount: 9, runsSinceLastProgress: 4 }, []],
    ["recent progress", { recentFailuresCount: 5, recentExecutionsCount: 10, runsSinceLastProgress: 3 }, []],
    ["repeated failures", { recentFailuresCount: 5, recentExecutionsCount: 10, runsSinceLastProgress: 4 }, ["repeated_failures"]],
  ];
  for (const [name, fields, expected] of cases) {
    const result = affect.evaluateAffectReview({ vector: high, stage: fields && { ...stage, ...fields } });
    assert.deepEqual(result.triggers, expected, name);
    assert.equal(result.reviewDue, expected.length > 0, name);
    assert.equal(Boolean(result.reason), expected.length > 0, name);
  }
  for (const [totalOnlineMs, totalRuns, due] of [[60100, 18, true], [60099, 18, false], [60100, 17, false]] as const) {
    const result = affect.evaluateAffectReview({ vector: high, config: { stallRuns: 1 }, stage: { ...stage, runsSinceLastProgress: 1 },
      reviewClock: { ...clock, totalOnlineMs, totalRuns }, now: 999999999999 });
    assert.equal(result.stalled, true);
    assert.equal(result.cooldownElapsed, due);
    assert.equal(result.reviewDue, due);
    assert.deepEqual(result.triggers, ["frustration_stalled", "boredom_stalled"]);
  }
});

test("cooldown samples the configured interval", () => {
  for (const [sample, ms] of [[-1, 1200000], [0.5, 1650000], [1.1, 2100000], [NaN, 1200000]]) {
    assert.equal(affect.computeNextReviewCooldownMs(affect.resolveAffectConfig(), () => sample!), ms);
  }
  const actual = affect.computeNextReviewCooldownMs(affect.DEFAULT_AFFECT_CONFIG);
  assert.ok(actual >= 1200000 && actual <= 2100000);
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
    ["invalid threshold", { config: { boredomReviewThreshold: 2 } }, /config.boredomReviewThreshold/],
    ["inverted cooldown", { config: { reviewCooldownMinMinutes: 36 } }, /reviewCooldownMaxMinutes/],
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
    ...full, vector: { ...vector, frustration: 0.8 }, stage: { ...full.stage, runsSinceLastProgress: 6 },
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
      stage: { ...stage, runsSinceLastProgress: 12 },
      recentDrivers: [{ ...driver, at: 10, detail: "earlier" }, { ...driver, at: 20, detail: "latest" }, { ...driver, at: 5, detail: "oldest" }],
      reviewClock: { ...clock, totalRuns: 17 },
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
  assert.equal(affect.resolveAffectConfig({ stallRuns: undefined }).stallRuns, 12);
  assert.deepEqual(affect.DEFAULT_AFFECT_VECTOR, { energy: 0.9, boredom: 0.2, frustration: 0, satisfaction: 0.4, curiosity: 0.6 });
  assert.ok(Object.isFrozen(affect.DEFAULT_AFFECT_VECTOR));
  assert.ok(Object.isFrozen(affect.DEFAULT_AFFECT_CONFIG));
});

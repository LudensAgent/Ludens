import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AffectSessionController,
  classifySignalForAffect,
  loadStoppedSessionAffect,
  summarizeCurrentMethodForAudit,
} from "@ludensagent/composition/affect-controller";
import {
  createAgendaStore,
  type WorkingContext,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state";
import type { GameSignal } from "@ludensagent/core/events";

const signal = (type: string, urgency: GameSignal["urgency"] = "critical", timestamp = 0): GameSignal => ({
  id: type,
  sessionId: "s",
  gameId: "example",
  source: "adapter",
  category: "event",
  type,
  urgency,
  summary: type,
  timestamp,
  payload: {},
});

test("signal classification uses complete event suffixes and urgency", () => {
  for (const [type, expected] of [
    ["actor.defeated", "severe_setback"],
    ["death", "severe_setback"],
    ["near_death", undefined],
    ["actor.DAMAGED", "minor_setback"],
    ["dimension_changed", "novelty"],
    ["other", undefined],
  ])
    assert.equal(classifySignalForAffect(signal(type!))?.driverKind, expected, type);
  assert.equal(classifySignalForAffect(signal("actor.death", "normal")), undefined);
  assert.equal(classifySignalForAffect(signal("player.death", "high"))?.driverKind, "severe_setback");
  assert.equal(classifySignalForAffect(signal("player.near_death", "high")), undefined);
  for (const [type, noveltyScope, strength] of [
    ["world.DIMENSION_CHANGED", "dimension", 0.35],
    ["object.Discovery", "general", 1],
    ["discovered", "general", 1],
    ["project.milestone", "general", 1],
    ["actor.advancement", "general", 1],
  ] as const) {
    assert.deepEqual(classifySignalForAffect(signal(type, "low")), {
      event: { type: "novelty", strength }, driverKind: "novelty", noveltyScope, detail: type,
    }, type);
  }
});

test("progress clocks exclude overlapping paused and offline intervals across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "affect-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { sessionDir: dir, sessionKey: "s", config: { enabled: true }, clock: () => 0 };
  const controller = new AffectSessionController(options);
  await controller.load();
  const workspace = await createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
  }).create({ sessionId: "s", summary: "Observe" });
  const input = {
    workspace,
    hasToolCalls: true,
    isWaiting: false,
    openAgendas: [],
    suspendedStages: [],
    offlineIntervals: [{ from: 1000, to: 5000 }],
    pausedIntervals: [{ from: 4000, to: 8000 }],
  };
  await controller.recordRun({ ...input, at: 0 });
  await controller.recordRun({ ...input, at: 10000 });
  const restored = new AffectSessionController(options);
  await restored.load();
  const status = restored.readStatus(10000, [], []);
  assert.equal(status.stageOnlineMinutes, 3000 / 60000);
  assert.equal(status.runsSinceLastProgress, 2);
});

test("stalled runs and repeated actions accumulate affect, bounded reviews leave workspace and agenda intact", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-review-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const options = {
    sessionDir,
    sessionKey: "s",
    clock: () => 0,
    rand: () => 0,
    config: {
      enabled: true,
      stallRuns: 2,
      frustrationReviewThreshold: 0.1,
      reviewCooldownMinMinutes: 5,
      reviewCooldownMaxMinutes: 5,
      reviewCooldownRuns: 2,
    },
  };
  const controller = new AffectSessionController(options);
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const workspace = await store.create({
    sessionId: "s",
    horizon: "stage",
    summary: "Read the instruments",
    checklist: ["Record readings"],
  });
  const agenda = createAgendaStore();
  await agenda.add(Array.from({ length: 8 }, (_, i) => ({ text: "Question " + i })));
  const input = {
    workspace,
    at: 0,
    hasToolCalls: true,
    isWaiting: false,
    pausedIntervals: [],
    offlineIntervals: [],
    openAgendas: await agenda.listOpen(),
    suspendedStages: [],
  };
  await controller.recordRun(input);
  assert.equal(controller.readOverviewSummary(0, [], []), "steady");
  await controller.recordSignal(signal("actor.death"), [], []);
  const review = await controller.recordRun(input);
  assert.ok(review);
  assert.equal(review.id, "session:s:stage-review:1");
  const facts = JSON.parse(review.summary);
  assert.equal(facts.currentStage.workspaceId, workspace.workspaceId);
  assert.equal(facts.candidateAgendas.length, 6);
  assert.match(facts.reason, /stalled with frustration/);
  assert.equal(facts.recentStages.length, 0);
  assert.ok(Math.abs(controller.readStatus(0, [], []).vector.frustration - 0.108) < 1e-9, "setback and one stalled run");
  assert.match(controller.readOverviewSummary(0, [], []), /0m online \/ 2 runs without checklist progress/);
  assert.equal(controller.consumeEscalation(), true);
  assert.equal(controller.consumeEscalation(), false);
  for (const status of ["cancelled", "unknown", "failed", ...Array<string>(6).fill("completed")]) {
    await controller.recordExecution({
      ...input,
      skillId: "observe",
      status,
      repetitionDetected: status === "failed",
    });
  }
  const beforeTime = controller.readStatus(0, [], []);
  assert.ok(Math.abs(beforeTime.vector.frustration - 0.17) < 1e-9,
    "failure, repetition and three stalled streak completions");
  assert.ok(Math.abs(beforeTime.vector.boredom - 0.32) < 1e-9,
    "one stalled run, one repetition and three stalled streak completions");
  assert.match(controller.readOverviewSummary(0, [], []), /recent failures/);
  assert.equal(
    await controller.recordRun({ ...input, at: 300_000, pausedIntervals: [{ from: 0, to: 300_000 }] }),
    undefined,
  );
  assert.equal(await controller.recordRun({ ...input, at: 301_000 }), undefined);
  await controller.recordSignal(signal("fatal", "critical", 500_000), [], []);
  const second = await controller.recordRun({ ...input, at: 600_000 });
  assert.equal(second?.id, "session:s:stage-review:2");
  const afterSecond = controller.readStatus(600_000, [], []).vector.frustration;
  assert.ok(afterSecond > 0.25 && afterSecond < 0.30,
    `five online minutes calm gently while three stalled runs and a second severe setback add frustration (got ${afterSecond})`);
  assert.doesNotMatch(second!.summary, /you should|failing approach|does not work|行不通/i);
  assert.deepEqual(await store.getActive("s"), workspace);
  assert.deepEqual(await agenda.listOpen(), input.openAgendas);
  await controller.flush();
  const restored = new AffectSessionController(options);
  await restored.load();
  assert.equal(restored.consumeEscalation(), true);
  assert.equal(restored.readStatus(600_000, [], []).lastReviewAt, 600_000);
  await restored.flush();
});

test("stage_review reports bounded stage and parent constraints with audit metadata", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "affect-constraints-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 0,
  });
  const project = await store.create({ sessionId: "s", horizon: "project" });
  const stage = await store.create({
    sessionId: "s",
    horizon: "stage",
    parentWorkspaceId: project.workspaceId,
    constraints: [{ text: "Stage only", appliesWhen: "Near hazard", revisitWhen: "Hazard cleared" }],
  });
  const prefix = "L".repeat(160);
  const constraints = [
    { id: "legacy", text: prefix + "extra", appliesWhen: "Gate is closed", evidenceRefs: ["gate"], createdAt: 0 },
    { id: "current", text: "Limit transfers", appliesWhen: "Quota is low", revisitWhen: "Quota resets", evidenceRefs: [], createdAt: 120_000 },
    ...["c3", "c4", "c5", "c6", "c7"].map(id => ({ id, text: "Hold", evidenceRefs: [] })),
  ];
  for (const [label, parentProject, expected] of [
    ["missing parent", null, undefined],
    ["empty parent", project, undefined],
    ["mixed conditions", { ...project, constraints }, [
      { id: "legacy", text: prefix, appliesWhen: "Gate is closed", missingRevisitWhen: true, ageMinutes: 5 },
      { id: "current", text: "Limit transfers", appliesWhen: "Quota is low", revisitWhen: "Quota resets", ageMinutes: 3 },
      ...["c3", "c4", "c5", "c6"].map(id => ({ id, text: "Hold", missingAppliesWhen: true, missingRevisitWhen: true })),
    ]],
  ] as const) {
    const controller = new AffectSessionController({
      sessionDir: join(dir, label), sessionKey: "s", clock: () => 0, config: { enabled: true, overdueStageMinutes: 5 },
    });
    const before = structuredClone(parentProject);
    const input = {
      workspace: stage, parentProject, hasToolCalls: true, isWaiting: false,
      offlineIntervals: [], pausedIntervals: [], openAgendas: [], suspendedStages: [],
    };
    assert.equal(await controller.recordRun({ ...input, at: 0 }), undefined, label);
    const review = await controller.recordRun({ ...input, at: 300_000 });
    assert.equal(review?.source, "stage_review", label);
    const payload = JSON.parse(review.summary);
    assert.deepEqual(payload.stageConstraints, [
      { id: stage.constraints[0]!.id, text: "Stage only", appliesWhen: "Near hazard", revisitWhen: "Hazard cleared", ageMinutes: 5 },
    ], label);
    assert.deepEqual(payload.projectConstraints, expected, label);
    assert.match(payload.note, /Audit stored state:.*removeConstraintIds/, label);
    assert.deepEqual(parentProject, before, label);
  }

  // Also verify projectAnchors & projectFindings surface cleanly in stage_review without mutating parentProject.
  const projectWithArtifacts = {
    ...project,
    anchors: [
      { id: "anc_11", label: "Unverified obsidian", location: "(120,56,141)", space: "overworld", note: "Maybe portal", createdAt: 60_000 },
    ],
    findings: [
      { id: "wf_1", kind: "inferred" as const, statement: "Old route assumption", evidenceRefs: [], createdAt: 120_000 },
    ],
  };
  const beforeArtifacts = structuredClone(projectWithArtifacts);
  const controller2 = new AffectSessionController({
    sessionDir: join(dir, "anchors-findings"), sessionKey: "s", clock: () => 0, config: { enabled: true, overdueStageMinutes: 5 },
  });
  const artifactInput = {
    workspace: stage, parentProject: projectWithArtifacts, hasToolCalls: true, isWaiting: false,
    offlineIntervals: [], pausedIntervals: [], openAgendas: [], suspendedStages: [],
  };
  assert.equal(await controller2.recordRun({ ...artifactInput, at: 0 }), undefined);
  const review2 = await controller2.recordRun({ ...artifactInput, at: 300_000 });
  const payload2 = JSON.parse(review2!.summary);
  assert.deepEqual(payload2.projectAnchors, [
    { id: "anc_11", label: "Unverified obsidian", location: "(120,56,141)", space: "overworld", note: "Maybe portal", ageMinutes: 4 },
  ]);
  assert.deepEqual(payload2.projectFindings, [
    { id: "wf_1", kind: "inferred", statement: "Old route assumption", ageMinutes: 3 },
  ]);
  assert.match(payload2.note, /removeAnchorIds\/removeFindingIds/);
  assert.deepEqual(projectWithArtifacts, beforeArtifacts);
});

test("completed executions retain their normal affect while the repetition signal stays active", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-completed-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const controller = new AffectSessionController({
    sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true },
  });
  const input = { at: 0, offlineIntervals: [], pausedIntervals: [], repetitionDetected: true };
  for (const skillId of ["survey", ...Array<string>(6).fill("measure")]) {
    await controller.recordExecution({ ...input, skillId, status: "completed" });
  }
  const state = controller.readCognitionState(0, [], []);
  assert.deepEqual(state.recentDrivers, []);
  assert.equal(state.vector.frustration, 0);
  assert.ok(Math.abs(state.vector.boredom - 0.18) < 1e-9, "the fifth and sixth measure completions raise boredom");

  await controller.recordExecution({ ...input, skillId: "measure", status: "failed" });
  assert.deepEqual(
    controller.readCognitionState(0, [], []).recentDrivers?.map(({ kind }) => kind),
    ["execution_failed", "repetition_detected"],
  );
});

test("repetition affects non-completed executions once per 90 online seconds", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-repetition-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const controller = new AffectSessionController({
    sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true },
  });
  const workspace = await createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
  }).create({ sessionId: "s", summary: "Measure" });
  const offlineIntervals = [{ from: 20_000, to: 50_000 }];
  const pausedIntervals = [{ from: 40_000, to: 70_000 }];
  const input = { skillId: "measure", repetitionDetected: true, offlineIntervals, pausedIntervals };
  await controller.recordRun({
    at: 0, workspace, hasToolCalls: false, isWaiting: false,
    openAgendas: [], suspendedStages: [], offlineIntervals, pausedIntervals,
  });
  for (const status of ["failed", "failed", "completed"]) {
    await controller.recordExecution({ ...input, at: 0, status });
  }
  const initial = controller.readCognitionState(0, [], []);
  assert.ok(Math.abs(initial.vector.frustration - 0.024) < 1e-9, "two failures, one repetition and one completion");
  assert.ok(Math.abs(initial.vector.boredom - 0.205) < 1e-9, "one repetition and one short-streak completion");

  const before = controller.readCognitionState(139_999, offlineIntervals, pausedIntervals);
  await controller.recordExecution({ ...input, at: 139_999, status: "budget_stopped" });
  assert.deepEqual(
    controller.readCognitionState(139_999, offlineIntervals, pausedIntervals), before,
    "89,999 online milliseconds is still inside the cooldown",
  );
  await controller.recordExecution({ ...input, at: 140_000, status: "cancelled" });
  await controller.recordExecution({ ...input, at: 140_001, status: "failed" });
  const state = controller.readCognitionState(140_001, offlineIntervals, pausedIntervals);
  assert.deepEqual(state.recentDrivers?.map(({ kind, at }) => [kind, at]), [
    ["execution_failed", 0], ["repetition_detected", 0], ["execution_failed", 0],
    ["repetition_detected", 140_000], ["execution_failed", 140_001],
  ]);
  assert.equal(state.stage?.recentExecutionsCount, 4);
  assert.equal(state.stage?.recentFailuresCount, 3);
});

test("restart preserves the repetition cooldown and legacy snapshots can start one", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-repetition-restart-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const options = { sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true } };
  const offlineIntervals = [{ from: 10_000, to: 30_000 }];
  const input = {
    skillId: "measure", status: "budget_stopped", repetitionDetected: true, offlineIntervals, pausedIntervals: [],
  };
  const first = new AffectSessionController(options);
  await first.recordExecution({ ...input, at: 0 });
  const file = join(sessionDir, "affect-state.json");
  const saved = await readFile(file, "utf8");

  const restored = new AffectSessionController(options);
  await restored.load(30_000);
  await restored.recordExecution({ ...input, at: 109_999 });
  assert.equal(await readFile(file, "utf8"), saved, "a throttled outcome leaves the persisted state intact");
  await restored.recordExecution({ ...input, at: 110_000 });
  const restarted = restored.readCognitionState(110_000, offlineIntervals, []);
  assert.deepEqual(restarted.recentDrivers?.map(({ at }) => at), [0, 110_000]);

  const { lastRepetitionAffectAt, stagesCompletedSinceMilestoneProgress, ...legacy } = JSON.parse(saved);
  assert.equal(lastRepetitionAffectAt, 0);
  assert.equal(stagesCompletedSinceMilestoneProgress, 0);
  await writeFile(file, JSON.stringify(legacy));
  const fromLegacy = new AffectSessionController(options);
  await fromLegacy.load(30_000);
  await fromLegacy.recordExecution({ ...input, at: 30_000 });
  const loaded = fromLegacy.readCognitionState(30_000, offlineIntervals, []);
  assert.deepEqual(loaded.recentDrivers?.map(({ at }) => at), [0, 30_000]);
});

test("signal cooldowns count online time across restart and keep novelty scopes independent", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-cooldowns-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const offline = [{ from: 2_000, to: 22_000 }];
  const paused = [{ from: 12_000, to: 32_000 }];
  for (const [type, relatedType, cooldownMs, expected] of [
    ["actor.injured", "actor.hurt", 30_000, [0.9, 0.2, 0.015, 0.4, 0.6]],
    ["world.discovered", "project.milestone", 120_000, [0.9, 0.14, 0, 0.43, 0.68]],
    ["world.dimension_changed", "dimension_changed", 600_000, [0.9, 0.179, 0, 0.4105, 0.628]],
  ] as const) {
    const options = { sessionDir: join(sessionDir, type), sessionKey: "s", clock: () => 0, config: { enabled: true } };
    const first = new AffectSessionController(options);
    await first.recordSignal(signal(type), [], []);
    const { energy, boredom, frustration, satisfaction, curiosity } = first.readCognitionState(0, [], []).vector;
    assert.deepEqual([energy, boredom, frustration, satisfaction, curiosity].map(value => Number(value.toFixed(6))), expected, type);

    const file = join(options.sessionDir, "affect-state.json");
    const saved = await readFile(file, "utf8");
    const restored = new AffectSessionController(options);
    await restored.load(32_000);
    const expiresAt = cooldownMs + 30_000;
    assert.equal(restored.recordSignal(signal(relatedType, "normal", expiresAt - 1), offline, paused), undefined, type);
    assert.equal(await readFile(file, "utf8"), saved, type);
    const expectedTimestamps = [0, expiresAt];
    if (type === "world.dimension_changed") {
      await restored.recordSignal(signal("world.discovery", "normal", expiresAt - 1), offline, paused);
      expectedTimestamps.splice(1, 0, expiresAt - 1);
    }
    await restored.recordSignal(signal(relatedType, "normal", expiresAt), offline, paused);
    assert.deepEqual(restored.readCognitionState(expiresAt, offline, paused).recentDrivers?.map(driver => driver.at),
      expectedTimestamps, type);

    const legacy = JSON.parse(saved);
    delete legacy.lastNoveltyAt;
    delete legacy.lastDimensionNoveltyAt;
    delete legacy.state.lastMilestoneReviewStages;
    await writeFile(file, JSON.stringify(legacy));
    const fromLegacy = new AffectSessionController(options);
    await fromLegacy.load(32_000);
    if (type !== "actor.injured") {
      await fromLegacy.recordSignal(signal(relatedType, "normal", 32_000), offline, paused);
      assert.deepEqual(fromLegacy.readCognitionState(32_000, offline, paused).recentDrivers?.map(driver => driver.at),
        [0, 32_000], type);
    }
  }
});

test("reads and signal recording use the observed mode and recent failure rate", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-mode-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const input = { offlineIntervals: [], pausedIntervals: [], openAgendas: [], suspendedStages: [], at: 0 };
  for (const [label, mode, statuses, expectedEnergy] of [
    ["working run", "working", [], 0.893333],
    ["working execution", "execution", ["completed"], 0.893333],
    ["three failures are too few samples", "execution", ["failed", "failed", "failed"], 0.893333],
    ["one failure in four executions", "execution", ["failed", "completed", "completed", "completed"], 0.893333],
    ["half of four executions failed", "execution", ["failed", "failed", "completed", "completed"], 0.89],
    ["waiting with tool calls", "waiting", [], 0.98],
    ["idle run", "idle", [], 0.98],
  ] as const) {
    const controller = new AffectSessionController({
      sessionDir: join(sessionDir, label), sessionKey: "s", clock: () => 0, config: { enabled: true },
    });
    for (const [index, status] of statuses.entries()) {
      await controller.recordExecution({ ...input, skillId: `measure-${index}`, status, repetitionDetected: false });
    }
    if (mode !== "execution") {
      await controller.recordRun({ ...input, workspace: null, hasToolCalls: mode !== "idle", isWaiting: mode === "waiting" });
    }
    const at = 144_000;
    const projected = controller.readCognitionState(at, [], []).vector;
    assert.equal(Number(projected.energy.toFixed(6)), expectedEnergy, label);
    if (mode === "waiting" || mode === "idle") {
      assert.equal(Number(projected.boredom.toFixed(6)), mode === "waiting" ? 0.32 : 0.08, label);
    }
    await controller.recordSignal(signal("actor.hurt", "normal", at), [], []);
    const observed = controller.readCognitionState(at, [], []);
    assert.equal(Number(observed.vector.energy.toFixed(6)), expectedEnergy, label);
    assert.equal(observed.recentDrivers?.at(-1)?.kind, "minor_setback", label);
  }
});

test("recent execution history survives restart and is bounded", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-history-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const options = { sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true } };
  const first = new AffectSessionController(options);
  await first.recordSignal(signal("injured"), [], []);
  const restored = new AffectSessionController(options);
  await restored.load();
  await restored.recordSignal(signal("other", "low"), [], []);
  assert.deepEqual(restored.readCognitionState(0, [], []).recentDrivers?.map(d => d.kind), ["minor_setback"]);
  for (let i = 0; i < 17; i++) {
    await restored.recordExecution({
      at: 6000,
      offlineIntervals: [],
      pausedIntervals: [],
      skillId: "observe-" + i,
      status: i === 16 ? "completed" : "failed",
      repetitionDetected: false,
    });
  }
  const workspace = await createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
  }).create({ sessionId: "s", summary: "Observe" });
  await restored.recordRun({
    workspace,
    at: 6000,
    hasToolCalls: false,
    isWaiting: true,
    offlineIntervals: [],
    pausedIntervals: [],
    openAgendas: [],
    suspendedStages: [],
  });
  const state = restored.readCognitionState(6000, [], []);
  assert.equal(state.stage?.recentExecutionsCount, 16);
  assert.equal(state.stage?.recentFailuresCount, 15);
  assert.equal(state.recentDrivers?.length, 8);
  await restored.recordExecution({
    at: 6001, offlineIntervals: [], pausedIntervals: [], skillId: "observe", status: "unknown", repetitionDetected: true,
  });
  const repeated = restored.readCognitionState(6001, [], []);
  assert.equal(repeated.recentDrivers?.at(-1)?.kind, "repetition_detected");
  assert.equal(repeated.stage?.recentFailuresCount, 15, "an unknown terminal state is not evidence of failure");
});

test("stage history records transitions and progress is independent of tool completion", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-stages-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const controller = new AffectSessionController({
    sessionDir,
    sessionKey: "s",
    clock: () => 0,
    config: { enabled: true },
  });
  const workspace = await createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 0,
  }).create({ sessionId: "s", horizon: "stage", summary: "Check", checklist: ["Check"] });
  const input = {
    hasToolCalls: true,
    isWaiting: false,
    at: 0,
    pausedIntervals: [],
    offlineIntervals: [],
    openAgendas: [],
    suspendedStages: [],
  };
  const run = (ws: WorkingContext | null, at: number, previousWorkspace?: WorkingContext) =>
    controller.recordRun({ ...input, workspace: ws, at, ...(previousWorkspace && { previousWorkspace }) });
  await run(workspace, 0);
  const blocked = {
    ...workspace,
    checklist: workspace.checklist!.map((item) => ({ ...item, status: "blocked" as const })),
  };
  await run(blocked, 100);
  const revised = { ...blocked, lastProgressAt: 200 };
  await run(revised, 200);
  assert.equal(controller.readStatus(200, [], []).runsSinceLastProgress, 0);
  const done = {
    ...workspace,
    goal: "Check",
    checklist: workspace.checklist!.map((item) => ({ ...item, status: "done" as const })),
  };
  await controller.recordRun({ ...input, workspace: done, at: 300, parentProject: {
    ...workspace, horizon: "project", milestones: [{ id: "m", title: "Measure", status: "done", updatedAt: 300 }],
  } });
  assert.equal(controller.readStatus(300, [], []).stalledOnlineMinutes, 0);
  await run(null, 400, { ...done, lifecycle: "closed" });
  await run(workspace, 500);
  await run({ ...workspace, lifecycle: "suspended" }, 600);
  await run(workspace, 700);
  await run({ ...workspace, workspaceId: "ws_2" }, 800);
  await run(null, 900);
  const history = controller.readCognitionState(900, [], []).recentStages;
  assert.deepEqual(
    history?.map((entry) => entry.outcome),
    ["completed", "suspended", "switched", "abandoned"],
  );
  for (let i = 0; i < 14; i++) await run({ ...workspace, workspaceId: "stage-" + i }, 1000 + i);
  assert.equal(controller.readCognitionState(1100, [], []).recentStages?.length, 12);
});

test("leaving an unfinished stage restores energy only when the prior stage was a struggle", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-stage-switch-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const workspace = await createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
  }).create({ sessionId: "s", horizon: "stage", summary: "Measure", checklist: ["Measure"] });
  const input = {
    workspace, hasToolCalls: true, isWaiting: false, at: 0,
    offlineIntervals: [], pausedIntervals: [], openAgendas: [], suspendedStages: [],
  };
  for (const [label, runs, energy, frustration, expected] of [
    ["routine switch at energy threshold", 1, 0.45, 0.2, [0.45, 0.35, 0.13]],
    ["stalled with ordinary energy and frustration", 2, 0.7, 0.2, [0.8, 0.25, 0.13]],
    ["low energy alone", 1, 0.44, 0.2, [0.54, 0.25, 0.13]],
    ["high frustration alone", 1, 0.7, 0.5, [0.8, 0.25, 0.325]],
  ] as const) {
    const controller = new AffectSessionController({
      sessionDir: join(sessionDir, label), sessionKey: "s", clock: () => 0, config: { enabled: true, stallRuns: 2 },
    });
    for (let run = 0; run < runs; run++) await controller.recordRun(input);
    await controller.setVector({ energy, frustration, boredom: 0.4 });
    await controller.recordRun({
      ...input, workspace: { ...workspace, workspaceId: "next" }, previousWorkspace: workspace,
    });
    const state = controller.readCognitionState(0, [], []);
    assert.equal(state.recentStages?.at(-1)?.outcome, "switched", label);
    assert.deepEqual([state.vector.energy, state.vector.boredom, state.vector.frustration]
      .map(value => Number(value.toFixed(6))), expected, label);
  }
});

test("stage reviews include the latest four completed parent milestones only on milestone stalls", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "affect-milestone-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const title = "T".repeat(120);
  const evidence = "E".repeat(120);
  const project = await store.create({
    sessionId: "s", horizon: "project",
    milestones: ["Outline", title + " extra", "Sample", "Verify", "Compare", "Report", "Retired check"],
  });
  const withHistory = await store.update({
    sessionId: "s", workspaceId: project.workspaceId, expectedRevision: project.revision,
    operationId: "record-review", revisionReason: "Retire the duplicate check",
    milestoneOps: [
      { op: "mark_done", id: "ms_1" },
      { op: "mark_done", id: "ms_2", evidence: evidence + " extra" },
      { op: "mark_done", id: "ms_3", evidence: "One observation" },
      { op: "mark_done", id: "ms_5" },
      { op: "mark_done", id: "ms_6", evidence: "Filed" },
      { op: "drop", id: "ms_7" },
    ],
  });
  const stage = await store.create({
    sessionId: "s", horizon: "stage", parentWorkspaceId: project.workspaceId, checklist: ["Observe"],
  });
  const closed: WorkingContext = {
    ...stage, lifecycle: "closed", checklist: stage.checklist!.map(item => ({ ...item, status: "done" })),
  };
  const latestFour = [
    { id: "ms_2", title, status: "done", evidence },
    { id: "ms_3", title: "Sample", status: "done", evidence: "One observation" },
    { id: "ms_5", title: "Compare", status: "done" },
    { id: "ms_6", title: "Report", status: "done", evidence: "Filed" },
  ];
  for (const [label, parentProject, workspace, trigger, expected] of [
    ["stall with history", withHistory, closed, "milestone_stalled", latestFour],
    ["stall without history", project, closed, "milestone_stalled", undefined],
    ["overdue with history", withHistory, stage, "stage_overdue", undefined],
  ] as const) {
    const controller = new AffectSessionController({
      sessionDir: join(dir, label), sessionKey: "s", clock: () => 0,
      config: { enabled: true, overdueStageMinutes: 5 },
    });
    const input = {
      parentProject, hasToolCalls: true, isWaiting: false, offlineIntervals: [], pausedIntervals: [],
      openAgendas: [], suspendedStages: [],
    };
    for (const workspaceId of ["prior-1", "prior-2", "prior-3", "prior-4", "prior-5"]) {
      await controller.recordRun({ ...input, at: 0, workspace: { ...stage, workspaceId } });
      await controller.recordRun({ ...input, at: 0, workspace: { ...closed, workspaceId } });
    }
    assert.equal(await controller.recordRun({ ...input, workspace: stage, at: 0 }), undefined, label);
    const review = await controller.recordRun({ ...input, workspace, at: 300_000 });
    assert.equal(review?.source, "stage_review", label);
    const facts = JSON.parse(review.summary);
    assert.deepEqual(facts.triggers, [trigger], label);
    if (expected) {
      assert.deepEqual(facts.completedParentMilestones, expected, label);
      assert.deepEqual(facts.parentMilestones, [{ id: "ms_4", title: "Verify", status: "pending" }], label);
    } else {
      assert.equal(Object.hasOwn(facts, "completedParentMilestones"), false, label);
    }
    if (trigger === "milestone_stalled") {
      assert.match(facts.note, /defer a blocked milestone and add\/activate an intermediate prerequisite milestone via milestoneOps/, label);
    }
  }
});

test("milestone reviews require six new closures, preserve spacing across restart, and allow a fresh stage", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-milestones-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const options = { sessionDir, sessionKey: "s", clock: () => 0, config: {
    enabled: true, reviewCooldownMinMinutes: 5, reviewCooldownMaxMinutes: 5, reviewCooldownRuns: 1,
  } };
  let controller = new AffectSessionController(options);
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const project = await store.create({ sessionId: "s", horizon: "project", summary: "Survey", milestones: ["Survey", "Verify"] });
  const stage = await store.create({ sessionId: "s", horizon: "stage", parentWorkspaceId: project.workspaceId,
    summary: "Measure", checklist: ["Measure"] });
  const done = { ...stage, checklist: stage.checklist!.map(item => ({ ...item, status: "done" as const })) };
  const agenda = createAgendaStore();
  await agenda.add([{ text: "Cross-check measurements" }]);
  const openAgendas = await agenda.listOpen();
  const before = structuredClone({ project, stage, openAgendas });
  const input = { at: 0, hasToolCalls: true, isWaiting: false, offlineIntervals: [], pausedIntervals: [],
    openAgendas, suspendedStages: [], parentProject: project };
  for (const [count, satisfaction, boredom] of [
    [1, 0.47, 0], [2, 0.47, 0], [3, 0.25, 0.08], [4, 0.25, 0.16], [5, 0.25, 0.24], [6, 0.25, 0.32],
  ] as const) {
    const workspaceId = `short-${count}`;
    assert.equal(await controller.recordRun({ ...input, workspace: { ...stage, workspaceId } }), undefined, workspaceId);
    await controller.setVector({ satisfaction: 0.25 });
    const review = await controller.recordRun({
      ...input, workspace: null, previousWorkspace: { ...done, workspaceId, lifecycle: "closed" },
    });
    if (count === 6) {
      assert.equal(review?.source, "stage_review", workspaceId);
      const facts = JSON.parse(review.summary);
      assert.deepEqual(facts.triggers, ["milestone_stalled"]);
      assert.equal(facts.reason, "6 stages closed without milestone progress");
      assert.equal(facts.stagesCompletedSinceMilestoneProgress, 6);
      assert.deepEqual(facts.parentMilestones, [
        { id: "ms_1", title: "Survey", status: "pending" },
        { id: "ms_2", title: "Verify", status: "pending" },
      ]);
      assert.match(facts.note, /milestone_stalled.*removeConstraintIds.*micro-stages/i);
    } else {
      assert.equal(review, undefined, workspaceId);
    }
    controller = new AffectSessionController(options);
    await controller.load();
    const state = controller.readCognitionState(0, [], []);
    assert.equal(state.stagesCompletedSinceMilestoneProgress, count, workspaceId);
    assert.equal(state.vector.satisfaction, satisfaction, workspaceId);
    assert.ok(Math.abs(state.vector.boredom - boredom) < 1e-9, workspaceId);
    const summary = controller.readOverviewSummary(0, [], []);
    assert.doesNotMatch(summary, /stages closed without milestone progress/, workspaceId);
  }
  assert.equal(controller.readCognitionState(0, [], []).lastMilestoneReviewStages, 6, "persisted review at six closures");
  const cooldownElapsed = { ...input, at: 300_000 };
  assert.equal(await controller.recordRun({ ...cooldownElapsed, workspace: null }), undefined, "after review cooldown");
  await controller.recordRun({ ...cooldownElapsed, workspace: stage });
  await controller.setVector({ satisfaction: 0.25, boredom: 0.32 }, cooldownElapsed.at);
  await controller.recordRun({ ...cooldownElapsed, workspace: done });
  assert.equal(controller.readStatus(cooldownElapsed.at, [], []).vector.satisfaction, 0.25, "rapid checklist progress");

  for (const skillId of ["survey", "inspect", "observe", "travel"]) {
    await controller.recordExecution({
      ...cooldownElapsed, skillId, status: "completed", repetitionDetected: false,
    });
  }
  assert.ok(
    Math.abs(controller.readStatus(cooldownElapsed.at, [], []).vector.boredom - 0.28) < 1e-9,
    "varied completions relieve accumulated boredom despite the milestone stall",
  );
  const fresh = { ...stage, workspaceId: "fresh-stage" };
  for (const count of [7, 8, 9, 10, 11, 12]) {
    const completed = { ...done, workspaceId: count === 7 ? stage.workspaceId : `short-${count}` };
    if (count !== 7) {
      await controller.recordRun({ ...cooldownElapsed, workspace: { ...stage, workspaceId: completed.workspaceId } });
    }
    const review = await controller.recordRun({
      ...cooldownElapsed, workspace: count === 12 ? fresh : null,
      previousWorkspace: { ...completed, lifecycle: "closed" },
    });
    assert.equal(review, undefined, `closure ${count}`);
    const state = controller.readCognitionState(cooldownElapsed.at, [], []);
    assert.equal(state.stagesCompletedSinceMilestoneProgress, count);
    assert.equal(state.lastMilestoneReviewStages, 6);
  }
  assert.equal(await controller.recordRun({ ...input, workspace: fresh, at: 1_199_999 }), undefined, "fresh stage has 899,999 ms");
  const at = 1_200_000;
  const review = await controller.recordRun({ ...input, workspace: fresh, at });
  assert.ok(review);
  const facts = JSON.parse(review.summary);
  assert.deepEqual(facts.triggers, ["milestone_stalled"]);
  assert.equal(facts.reason, "12 stages closed without milestone progress");
  assert.deepEqual(facts.candidateAgendas, openAgendas);
  assert.equal(controller.readCognitionState(at, [], []).lastMilestoneReviewStages, 12);

  const advanced = { ...project, milestones: project.milestones!.map((item, i) =>
    i === 0 ? { ...item, status: "done" as const } : item) };
  await controller.setVector({ satisfaction: 0.25 }, at);
  await controller.recordRun({ ...input, at, workspace: null,
    previousWorkspace: { ...done, workspaceId: fresh.workspaceId, lifecycle: "closed" }, parentProject: advanced });
  assert.equal(controller.readStatus(at, [], []).vector.satisfaction, 0.77, "closure and observed milestone progress");
  const progressed = controller.readCognitionState(at, [], []);
  assert.equal(progressed.stagesCompletedSinceMilestoneProgress, 0, "milestone progress resets the count");
  assert.equal(progressed.lastMilestoneReviewStages, 0, "milestone progress resets review spacing");
  assert.doesNotMatch(controller.readOverviewSummary(at, [], []), /stages closed without milestone progress/);
  const nextStage = { ...stage, workspaceId: "next-stage" };
  await controller.recordRun({ ...input, at, workspace: nextStage, parentProject: advanced });
  await controller.setVector({ satisfaction: 0.25 }, at);
  await controller.recordRun({ ...input, at, workspace: { ...done, workspaceId: nextStage.workspaceId }, parentProject: advanced });
  assert.equal(controller.readStatus(at, [], []).vector.satisfaction, 0.4, "ordinary checklist reward resumes");

  const file = join(sessionDir, "affect-state.json");
  const { stagesCompletedSinceMilestoneProgress, milestoneWorkspaceId, ...legacy } = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stagesCompletedSinceMilestoneProgress, 0);
  assert.equal(milestoneWorkspaceId, project.workspaceId);
  delete legacy.state.lastMilestoneReviewStages;
  await writeFile(file, JSON.stringify(legacy));
  controller = new AffectSessionController(options);
  await controller.load();
  const restored = controller.readCognitionState(at, [], []);
  assert.equal(restored.stagesCompletedSinceMilestoneProgress, 0, "legacy count");
  assert.equal(restored.lastMilestoneReviewStages, 0, "legacy review spacing");
  await controller.setVector({ satisfaction: 0.25 }, at);
  await controller.recordRun({ ...input, at, workspace: null, previousWorkspace: { ...done, workspaceId: nextStage.workspaceId, lifecycle: "closed" },
    parentProject: { ...project, milestones: project.milestones!.map(m => ({ ...m, status: "done" })) } });
  assert.equal(controller.readStatus(at, [], []).vector.satisfaction, 0.77, "legacy stage closure retains its parent milestone baseline");
  assert.deepEqual({ project, stage, openAgendas }, before, "reviews leave workspace and agenda inputs intact");
  assert.deepEqual(await agenda.listOpen(), before.openAgendas);
});

test("stage length, runs and prior closures determine when checklist and closure rewards apply", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-stage-length-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const parentProject = await store.create({ sessionId: "s", horizon: "project", summary: "Survey", milestones: ["Verify"] });
  const template = await store.create({ sessionId: "s", horizon: "stage", parentWorkspaceId: parentProject.workspaceId,
    summary: "Measure", checklist: ["Measure"] });
  const doneChecklist = template.checklist!.map(item => ({ ...item, status: "done" as const }));
  const input = { parentProject, hasToolCalls: false, isWaiting: false, offlineIntervals: [], pausedIntervals: [], openAgendas: [], suspendedStages: [] };
  for (const [workspaceId, priorClosures, at, runs, checklistReward, closureReward] of [
    ["first", 0, 0, 1, 0.15, 0.22], ["second", 1, 0, 1, 0.15, 0.22],
    ["brief with two runs", 2, 179_999, 2, 0, 0], ["brief with three runs", 2, 179_999, 3, 0.15, 0],
    ["three minutes with two runs", 2, 180_000, 2, 0.15, 0],
    ["long fourth stage", 3, 180_000, 3, 0.15, 0.22],
    ["long fifth stage", 4, 180_000, 3, 0.15, 0.22],
    ["long sixth stage", 5, 180_000, 3, 0.15, 0.22],
    ["long seventh stage", 6, 180_000, 3, 0.15, 0.22],
  ] as const) {
    const controller = new AffectSessionController({
      sessionDir: join(sessionDir, workspaceId), sessionKey: "s", clock: () => 0, config: { enabled: true },
    });
    for (let i = 0; i < priorClosures; i++) {
      const prior = { ...template, workspaceId: `prior-${i}` };
      await controller.recordRun({ ...input, workspace: prior, at: 0 });
      await controller.recordRun({
        ...input, workspace: null, previousWorkspace: { ...prior, checklist: doneChecklist, lifecycle: "closed" }, at: 0,
      });
    }
    const workspace = { ...template, workspaceId };
    for (let i = 0; i < runs; i++) await controller.recordRun({ ...input, workspace, hasToolCalls: true, at: 0 });
    await controller.setVector({ satisfaction: 0, energy: 0.5 }, at);
    const done = { ...workspace, checklist: doneChecklist };
    await controller.recordRun({ ...input, workspace: done, at });
    const afterChecklist = controller.readStatus(at, [], []).vector;
    assert.equal(afterChecklist.satisfaction, checklistReward, workspaceId);
    assert.equal(afterChecklist.energy, checklistReward === 0 ? 0.5 : 0.55, workspaceId);
    await controller.setVector({ satisfaction: 0, energy: 0.5 }, at);
    await controller.recordRun({ ...input, workspace: null, previousWorkspace: { ...done, lifecycle: "closed" }, at });
    const afterClosure = controller.readStatus(at, [], []).vector;
    assert.equal(afterClosure.satisfaction, closureReward, workspaceId);
    assert.equal(afterClosure.energy, closureReward === 0 ? 0.5 : 0.62, workspaceId);
  }
});

test("corrupt persisted affect fails closed and leaves the file intact", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-corrupt-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const file = join(sessionDir, "affect-state.json");
  const options = { sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true } };
  const controller = new AffectSessionController(options);
  await controller.recordSignal(signal("fatal"), [], []);
  const good = JSON.parse(await readFile(file, "utf8"));
  for (const raw of [
    null,
    { state: { vector: {} } },
    { ...good, state: { vector: good.state.vector } },
    { ...good, executions: [{}] },
    { ...good, sequence: -1 },
    { ...good, lastRepetitionAffectAt: -1 },
    ...[-1, 0.5, "bad", null].flatMap(value => [
      { ...good, state: { ...good.state, lastMilestoneReviewStages: value } },
      { ...good, lastNoveltyAt: value },
      { ...good, lastDimensionNoveltyAt: value },
    ]),
    { ...good, stagesCompletedSinceMilestoneProgress: -1 },
    { ...good, milestoneWorkspaceId: 3 },
    { ...good, pendingEscalation: "true" },
  ]) {
    const text = JSON.stringify(raw);
    await writeFile(file, text);
    await assert.rejects(() => new AffectSessionController(options).load(), text);
    assert.equal(await readFile(file, "utf8"), text, text);
  }
});

test("empty session status, blocked stage and suspended summary use only observed facts", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-facts-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const controller = new AffectSessionController({
    sessionKey: "s",
    sessionDir,
    config: { enabled: true, stallRuns: 2 },
  });
  const at = Date.now();
  assert.equal(controller.readStatus(at, [], []).stageOnlineMinutes, 0);
  assert.equal(controller.readStatus(at, [], []).runsSinceLastProgress, 0);
  await controller.recordSignal({ ...signal("discovery", "low", at), summary: "" }, [], []);
  assert.match(controller.readOverviewSummary(at, [], []), /novelty/);
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const ws = await store.create({ sessionId: "s", summary: "Observe", checklist: ["Inspect", "Measure"] });
  const workspace = {
    ...ws,
    checklist: ws.checklist!.map((item) => ({ ...item, status: "blocked" as const })),
  };
  const input = {
    workspace,
    at,
    hasToolCalls: true,
    isWaiting: false,
    offlineIntervals: [],
    pausedIntervals: [],
    openAgendas: [],
    suspendedStages: [],
  };
  assert.equal(await controller.recordRun(input), undefined, "first blocked run");
  assert.equal(controller.readStatus(at, [], []).stalled, false);
  assert.match(controller.readOverviewSummary(at, [], []), /0m online \/ 1 runs without checklist progress/);
  for (const run of [2, 3, 4, 5]) {
    assert.equal(await controller.recordRun(input), undefined, `blocked run ${run}`);
  }
  const signalDue = await controller.recordRun(input);
  assert.ok(signalDue, "sixth blocked run");
  assert.match(signalDue.summary, /all 2 remaining items blocked/);
  const [summary] = await store.list("s");
  await controller.recordRun({
    ...input,
    workspace: null,
    suspendedStages: [{ ...summary!, lifecycle: "suspended", checklistDone: 1, checklistTotal: 2 }],
  });
  const entry = controller.readCognitionState(at, [], []).recentStages?.at(-1);
  assert.equal(entry?.outcome, "suspended");
  assert.equal(entry?.checklistDone, 1);
});

test("flush reports an unwritable session directory and a later update can persist", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "affect-io-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionDir = join(dir, "session");
  await writeFile(sessionDir, "occupied");
  const options = { sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true } };
  const controller = new AffectSessionController(options);
  await assert.rejects(controller.recordSignal(signal("fatal"), [], [])!);
  await assert.rejects(controller.flush());
  await rm(sessionDir);
  await mkdir(sessionDir);
  await controller.recordSignal(signal("discovered"), [], []);
  const restored = new AffectSessionController(options);
  await restored.load();
  assert.deepEqual(
    restored.readCognitionState(0, [], []).recentDrivers?.map((driver) => driver.kind),
    ["severe_setback", "novelty"],
  );
});

test("operator updates preserve unedited fields, validate before mutation and exclude downtime", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-operator-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const options = { sessionDir, sessionKey: "s", config: { enabled: true } };
  assert.equal(await loadStoppedSessionAffect({ ...options, config: { enabled: false } }, 0), null);
  const controller = await loadStoppedSessionAffect(options, 0);
  assert.ok(controller);
  for (const value of [NaN, Infinity, -0.1, 1.1]) {
    await assert.rejects(controller.setVector({ energy: value }), /vector.energy/);
  }
  await assert.rejects(controller.setVector({}), /at least one affect field/);
  assert.deepEqual(controller.readCognitionState(0, [], []).recentDrivers, []);
  const status = await controller.setVector({ satisfaction: 1, energy: 0 });
  assert.equal(status.stalled, false);
  assert.equal(status.reviewDue, false);
  assert.deepEqual(status.vector, { satisfaction: 1, energy: 0, curiosity: 0.6, boredom: 0.2, frustration: 0 });
  const stopped = await loadStoppedSessionAffect(options, 600_000);
  assert.ok(stopped);
  assert.deepEqual(stopped.readStatus(600_000, [], []).vector, status.vector);
  await stopped.setVector({ curiosity: 0.25 }, 700_000, [], [{ from: 600_000 }]);
  assert.deepEqual(stopped.readStatus(700_000, [], []).vector, { ...status.vector, curiosity: 0.25 });
  assert.deepEqual(stopped.readCognitionState(700_000, [], []).recentDrivers?.at(-1), {
    kind: "operator_adjusted", detail: "operator adjusted affect values", at: 700_000,
  });
});

test("legacy open project workspaces track stall clocks and emit factual stage_review", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-legacy-project-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const controller = new AffectSessionController({
    sessionDir,
    sessionKey: "legacy-0145",
    clock: () => 0,
    rand: () => 0,
    config: {
      enabled: true,
      stallRuns: 2,
      frustrationReviewThreshold: 0.1,
      reviewCooldownMinMinutes: 10,
      reviewCooldownMaxMinutes: 10,
      reviewCooldownRuns: 2,
    },
  });
  const legacyProject: WorkingContext = {
    workspaceId: "ws_legacy_project",
    sessionId: "legacy-0145",
    revision: 61,
    horizon: "project",
    lifecycle: "open",
    goal: "Complete long-term project",
    summary: "Legacy project workspace with active checklist items",
    checklist: [
      { id: "c1", text: "Gather materials", status: "active", updatedAt: 0 },
    ],
    milestones: [
      { id: "m1", title: "Phase 1", status: "pending", updatedAt: 0 },
    ],
    findings: [],
    constraints: [],
    uncertainties: [],
    conflicts: [],
    pendingQueries: [],
    decisionRefs: [],
    evidenceRefs: [],
    artifactRefs: [],
    createdAt: 0,
    updatedAt: 0,
  };
  const input = {
    workspace: legacyProject,
    hasToolCalls: true,
    isWaiting: false,
    offlineIntervals: [],
    pausedIntervals: [],
    openAgendas: [],
    suspendedStages: [],
  };
  await controller.recordRun({ ...input, at: 0 });
  await controller.recordSignal(signal("actor.death", "critical", 60_000), [], []);
  const review = await controller.recordRun({ ...input, at: 120_000 });
  assert.ok(review, "legacy project workspace should trigger factual stage_review when stalled");
  const facts = JSON.parse(review.summary);
  assert.equal(facts.currentStage.workspaceId, "ws_legacy_project");
  assert.equal(facts.currentStage.horizon, "project");
  assert.equal(facts.currentStage.runsSinceLastProgress, 2);
  assert.equal(controller.readStatus(120_000, [], []).stalled, true);
  assert.equal(controller.readStatus(120_000, [], []).stageOnlineMinutes, 2);
  assert.doesNotMatch(review.summary, /you should|failing approach|does not work|行不通/i);

  // Switching from legacy project to a child stage records the switch cleanly and resets stage clocks.
  const frustrationBeforeSwitch = controller.readStatus(120_000, [], []).vector.frustration;
  const childStage: WorkingContext = {
    ...legacyProject,
    workspaceId: "ws_child_stage",
    horizon: "stage",
    parentWorkspaceId: legacyProject.workspaceId,
    goal: "Complete Phase 1 step",
    summary: "Bounded stage under legacy project",
    checklist: [{ id: "s1", text: "Collect initial batch", status: "active", updatedAt: 130_000 }],
    milestones: undefined,
  };
  await controller.recordRun({
    ...input,
    workspace: childStage,
    previousWorkspace: legacyProject,
    parentProject: legacyProject,
    at: 130_000,
  });
  const afterSwitch = controller.readCognitionState(130_000, [], []);
  assert.equal(afterSwitch.stage?.workspaceId, "ws_child_stage");
  assert.equal(afterSwitch.stage?.horizon, "stage");
  assert.equal(afterSwitch.stage?.runsSinceLastProgress, 1);
  assert.equal(afterSwitch.recentStages?.at(-1)?.horizon, "project");
  assert.equal(afterSwitch.recentStages?.at(-1)?.outcome, "switched");
  assert.ok(afterSwitch.vector.frustration < frustrationBeforeSwitch);
});

test("frontier-aware affect suppresses false penalties for partial progress, multi-leg exploration, and active expansion while preserving stationary/circling penalties and premature-abandon tempering", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "affect-frontier-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const stageA = await store.create({
    sessionId: "s",
    horizon: "stage",
    goal: "Explore east for livestock",
    summary: "Search east",
    checklist: ["Locate livestock"],
  });
  const stageB: WorkingContext = {
    ...stageA,
    workspaceId: "stage-b",
    goal: "Switch to backup task",
    summary: "Backup",
    checklist: [{ id: "chk_b", text: "Run backup", status: "pending", updatedAt: 0 }],
  };

  // 1. partial_progress executions never count as failures or inflate frustration/boredom.
  const partialCtrl = new AffectSessionController({
    sessionDir: join(dir, "partial"),
    sessionKey: "s",
    clock: () => 0,
    config: { enabled: true },
  });
  const baseRun = {
    workspace: stageA,
    hasToolCalls: true,
    isWaiting: false,
    offlineIntervals: [],
    pausedIntervals: [],
    openAgendas: [],
    suspendedStages: [],
  };
  await partialCtrl.recordRun({ ...baseRun, at: 0 });
  for (let i = 0; i < 6; i++) {
    await partialCtrl.recordExecution({
      at: (i + 1) * 10_000,
      offlineIntervals: [],
      pausedIntervals: [],
      skillId: "move.explore_toward",
      status: "partial_progress",
      repetitionDetected: false,
    });
  }
  const afterPartial = partialCtrl.readCognitionState(60_000, [], []);
  assert.equal(afterPartial.stage?.recentFailuresCount, 0, "partial_progress must not count as failure");
  assert.equal(afterPartial.vector.frustration, 0, "partial_progress must not raise frustration");
  assert.deepEqual(afterPartial.recentDrivers, [], "partial_progress must not log failure drivers");

  // 2. Repeated same-skill completions that expand the frontier reset sameActionStreak (no >=5 boredom spike),
  //    whereas circling/stationary completions still trigger the streak penalty.
  for (const [label, frontierExpanded, expectedBoredomDeltaPositive] of [
    ["frontier-expanding multi-leg exploration", true, false],
    ["stationary/circling same-skill loop", false, true],
  ] as const) {
    const ctrl = new AffectSessionController({
      sessionDir: join(dir, label.replace(/[^a-z]+/g, "-")),
      sessionKey: "s",
      clock: () => 0,
      config: { enabled: true },
    });
    await ctrl.setVector({ energy: 0.8, boredom: 0.2, frustration: 0.1, satisfaction: 0.4, curiosity: 0.5 });
    for (let i = 0; i < 6; i++) {
      await ctrl.recordExecution({
        at: 0,
        offlineIntervals: [],
        pausedIntervals: [],
        skillId: "move.explore_toward",
        status: "completed",
        repetitionDetected: false,
        frontierExpanded,
      });
    }
    const boredom = ctrl.readCognitionState(0, [], []).vector.boredom;
    if (expectedBoredomDeltaPositive) {
      assert.ok(boredom > 0.17, `${label}: 5th & 6th completions should raise boredom (got ${boredom})`);
    } else {
      assert.ok(boredom < 0.15, `${label}: frontier expansion should not trigger streak boredom (got ${boredom})`);
    }
  }

  // 3. activelyExpandingFrontier suppresses stagnant_run and grants mild 4-sector novelty (persisted across restart),
  //    while non-expanding stalled runs (or allBlocked) still apply stagnant_run.
  for (const [label, opts, expectStagnantFrustration] of [
    ["active frontier expansion", { activelyExpandingFrontier: true, unvisitedHorizontalSectors: 4 }, false],
    ["circling visited sectors", { activelyExpandingFrontier: false, unvisitedHorizontalSectors: 4 }, true],
    ["active expansion with all checklist blocked", { activelyExpandingFrontier: true, unvisitedHorizontalSectors: 4, allBlocked: true }, true],
  ] as const) {
    const sessionDir = join(dir, label.replace(/[^a-z]+/g, "-"));
    const ctrl = new AffectSessionController({
      sessionDir,
      sessionKey: "s",
      clock: () => 0,
      config: { enabled: true, stallRuns: 1 },
    });
    const ws = opts.allBlocked
      ? { ...stageA, checklist: stageA.checklist!.map((c) => ({ ...c, status: "blocked" as const })) }
      : stageA;
    await ctrl.setVector({ energy: 0.8, boredom: 0.3, frustration: 0.2, satisfaction: 0.4, curiosity: 0.5 });
    await ctrl.recordRun({
      ...baseRun,
      workspace: ws,
      at: 0,
      activelyExpandingFrontier: opts.activelyExpandingFrontier,
      unvisitedHorizontalSectors: opts.unvisitedHorizontalSectors,
    });
    const vec = ctrl.readCognitionState(0, [], []).vector;
    if (expectStagnantFrustration) {
      assert.ok(vec.frustration > 0.2, `${label}: stagnant_run should raise frustration (got ${vec.frustration})`);
    } else {
      assert.ok(Math.abs(vec.frustration - 0.186) < 1e-9, `${label}: stagnant_run suppressed and 4-sector novelty relieves frustration (got ${vec.frustration})`);
      assert.ok(vec.curiosity > 0.5, `${label}: crossing 4-sector tier should emit mild novelty`);
      // Persisted tier prevents re-awarding novelty for the same tier after restart.
      await ctrl.flush();
      const restored = new AffectSessionController({
        sessionDir,
        sessionKey: "s",
        clock: () => 0,
        config: { enabled: true, stallRuns: 1 },
      });
      await restored.load();
      // Same tier after restart must not re-fire; next tier within 120s cooldown stays suppressed, then fires once elapsed.
      const beforeSameTier = restored.readCognitionState(60_000, [], []).vector.curiosity;
      await restored.recordRun({
        ...baseRun,
        workspace: ws,
        at: 60_000,
        activelyExpandingFrontier: true,
        unvisitedHorizontalSectors: 4,
      });
      assert.ok(
        restored.readCognitionState(60_000, [], []).vector.curiosity <= beforeSameTier + 1e-9,
        "same 4-sector tier must not re-fire novelty after restart",
      );
      const beforeCooldown = restored.readCognitionState(90_000, [], []).vector.curiosity;
      await restored.recordRun({
        ...baseRun,
        workspace: ws,
        at: 90_000,
        activelyExpandingFrontier: true,
        unvisitedHorizontalSectors: 8,
      });
      assert.ok(
        restored.readCognitionState(90_000, [], []).vector.curiosity <= beforeCooldown + 1e-9,
        "novelty cooldown holds for next tier within 120s",
      );
      const beforeThirdTier = restored.readCognitionState(200_000, [], []).vector.curiosity;
      await restored.recordRun({
        ...baseRun,
        workspace: ws,
        at: 200_000,
        activelyExpandingFrontier: true,
        unvisitedHorizontalSectors: 12,
      });
      assert.ok(
        restored.readCognitionState(200_000, [], []).vector.curiosity > beforeThirdTier,
        "crossing a new 4-sector tier after 120s cooldown emits mild novelty",
      );
    }
  }

  // 4. Premature abandon tempers stage_switched relief unless switching from genuine struggle.
  for (const [label, frustration, stageOnlineMs, recentUnfinishedSwitches, expected] of [
    ["first quick 0-progress abandon", 0.3, 5 * 60_000, 1, [0.8, 0.4, 0.27]],
    ["repeated unfinished switch even after 20m", 0.3, 20 * 60_000, 2, [0.8, 0.4, 0.27]],
    ["first switch after long 20m stage keeps normal relief", 0.3, 20 * 60_000, 1, [0.8, 0.35, 0.195]],
    ["genuine high-frustration struggle keeps struggle relief", 0.55, 5 * 60_000, 2, [0.9, 0.25, 0.3575]],
  ] as const) {
    const ctrl = new AffectSessionController({
      sessionDir: join(dir, label.replace(/[^a-z0-9]+/g, "-")),
      sessionKey: "s",
      clock: () => 0,
      config: { enabled: true, stallRuns: 100 },
    });
    await ctrl.recordRun({ ...baseRun, at: 0 });
    await ctrl.recordRun({ ...baseRun, at: stageOnlineMs });
    await ctrl.setVector({ energy: 0.8, boredom: 0.4, frustration, satisfaction: 0.4, curiosity: 0.5 });
    await ctrl.recordRun({
      ...baseRun,
      workspace: stageB,
      previousWorkspace: stageA,
      at: stageOnlineMs,
      recentUnfinishedSwitches,
    });
    const vec = ctrl.readCognitionState(stageOnlineMs, [], []).vector;
    assert.deepEqual(
      [vec.energy, vec.boredom, vec.frustration].map((n) => Number(n.toFixed(6))),
      expected,
      label,
    );
  }
});

test("active frontier expansion relieves stalled energy drain and frustration creep unless circling or all-blocked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-affect-frontier-relax-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const openStage = await store.create({
    sessionId: "s",
    horizon: "stage",
    goal: "Find fortress",
    summary: "Exploring unvisited sectors",
    checklist: ["Locate fortress"],
  });
  const blockedStage: WorkingContext = {
    ...openStage,
    checklist: openStage.checklist!.map((item) => ({ ...item, status: "blocked" as const })),
  };

  const cases = [
    {
      label: "actively expanding frontier recovers energy and decays frustration over 10m",
      workspace: openStage,
      expanding: true,
      expectEnergyUp: true,
      expectFrustrationDown: true,
    },
    {
      label: "circling without frontier expansion drains energy and raises frustration over 10m",
      workspace: openStage,
      expanding: false,
      expectEnergyUp: false,
      expectFrustrationDown: false,
    },
    {
      label: "all-blocked stage keeps stalled drain even when activelyExpandingFrontier is true",
      workspace: blockedStage,
      expanding: true,
      expectEnergyUp: false,
      expectFrustrationDown: false,
    },
  ] as const;

  const results = new Map<string, { energy: number; frustration: number }>();
  for (const tc of cases) {
    const ctrl = new AffectSessionController({
      sessionDir: join(dir, tc.label.replace(/[^a-z0-9]+/gi, "-")),
      sessionKey: "s",
      clock: () => 0,
      config: { enabled: true, stallRuns: 1 },
    });
    const base = {
      workspace: tc.workspace,
      hasToolCalls: true,
      isWaiting: false,
      openAgendas: [],
      suspendedStages: [],
      offlineIntervals: [],
      pausedIntervals: [],
    };
    await ctrl.recordRun({ ...base, at: 0 });
    await ctrl.setVector({ energy: 0.2, boredom: 0.3, frustration: 0.8, satisfaction: 0.3, curiosity: 0.5 }, 0);
    await ctrl.recordExecution({
      at: 300_000,
      offlineIntervals: [],
      pausedIntervals: [],
      skillId: "move.explore_toward",
      status: "completed",
      repetitionDetected: false,
      frontierExpanded: tc.expanding,
    });
    await ctrl.recordRun({
      ...base,
      at: 600_000,
      activelyExpandingFrontier: tc.expanding,
    });
    const vec = ctrl.readCognitionState(600_000, [], []).vector;
    results.set(tc.label, { energy: vec.energy, frustration: vec.frustration });
    if (tc.expectEnergyUp) {
      assert.ok(vec.energy > 0.2, `${tc.label}: expected energy > 0.2, got ${vec.energy}`);
    } else {
      assert.ok(vec.energy < 0.2, `${tc.label}: expected energy < 0.2, got ${vec.energy}`);
    }
  }
  const expanding = results.get(cases[0].label)!;
  const circling = results.get(cases[1].label)!;
  const allBlocked = results.get(cases[2].label)!;
  assert.ok(expanding.frustration < circling.frustration, `expanding (${expanding.frustration}) should calm faster than circling (${circling.frustration})`);
  assert.ok(circling.frustration < allBlocked.frustration, `circling (${circling.frustration}) should be calmer than all-blocked (${allBlocked.frustration})`);
  assert.ok(allBlocked.frustration > 0.8, `all-blocked stalled run should raise frustration above 0.8 (got ${allBlocked.frustration})`);
});

test("fatal-hit minor_setback is deduplicated when followed immediately by severe_setback without double-refunding consecutive deaths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-affect-fatal-dedupe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctrl = new AffectSessionController({
    sessionDir: dir,
    sessionKey: "s",
    clock: () => 0,
    config: { enabled: true },
  });
  // Fatal hit (t=0) + death (t=1) should add net +0.10 frustration, not +0.115.
  await ctrl.recordSignal(signal("player.hurt", "normal", 0), [], []);
  assert.ok(Math.abs(ctrl.readCognitionState(0, [], []).vector.frustration - 0.015) < 1e-9);
  await ctrl.recordSignal(signal("player.death", "critical", 1), [], []);
  const afterFirstDeath = ctrl.readCognitionState(1, [], []).vector.frustration;
  assert.ok(Math.abs(afterFirstDeath - 0.10) < 1e-4, `expected ~0.10 after fatal hit + death, got ${afterFirstDeath}`);

  // A trailing minor_setback within 30s of death is suppressed by cooldown.
  assert.equal(ctrl.recordSignal(signal("player.hurt", "normal", 10_000), [], []), undefined);

  // A second death within 5s without an intervening minor_setback must NOT falsely refund 0.015.
  await ctrl.recordSignal(signal("player.death", "critical", 2_000), [], []);
  const afterSecondDeath = ctrl.readCognitionState(2_000, [], []).vector.frustration;
  assert.ok(afterSecondDeath > 0.195, `expected full +0.10 on second death without false refund, got ${afterSecondDeath}`);
});

test("summarizeCurrentMethodForAudit and stage_review surface stale currentMethod and negative-yield guidance without mutating workspace", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-affect-method-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 0,
  });
  const baseStage = await store.create({
    sessionId: "s",
    horizon: "stage",
    summary: "Search zone",
    currentMethod: "Sweep upper ridge for supplies",
    checklist: ["Collect supplies"],
  });
  const projectWs = await store.create({
    sessionId: "s",
    horizon: "project",
    summary: "Main campaign",
  });

  for (const [label, ws, expectedStale, expectDefined] of [
    ["fresh stage method", baseStage, false, true],
    ["stale via summaryRevision > methodRevision", { ...baseStage, revision: 3, summaryRevision: 3, currentMethodRevision: 1 }, true, true],
    ["stale via revision lag >= 3", { ...baseStage, revision: 4, summaryRevision: 1, currentMethodRevision: 1 }, true, true],
    ["project workspace omitted", { ...projectWs, currentMethod: "Legacy project method" }, false, false],
    ["closed stage omitted", { ...baseStage, lifecycle: "closed" as const }, false, false],
    ["blank method omitted", { ...baseStage, currentMethod: "   " }, false, false],
  ] as const) {
    const summary = summarizeCurrentMethodForAudit(ws);
    assert.equal(summary !== undefined, expectDefined, label);
    if (expectDefined) {
      assert.equal(summary!.stale, expectedStale, label);
      assert.equal(summary!.workspaceId, ws.workspaceId, label);
    }
  }

  const staleStage = { ...baseStage, revision: 8, summaryRevision: 8, currentMethodRevision: 6 };
  const before = structuredClone(staleStage);
  const ctrl = new AffectSessionController({
    sessionDir: join(dir, "review"),
    sessionKey: "s",
    clock: () => 0,
    config: { enabled: true, overdueStageMinutes: 5 },
  });
  const input = {
    workspace: staleStage,
    hasToolCalls: true,
    isWaiting: false,
    offlineIntervals: [],
    pausedIntervals: [],
    openAgendas: [],
    suspendedStages: [],
  };
  assert.equal(await ctrl.recordRun({ ...input, at: 0 }), undefined);
  const review = await ctrl.recordRun({ ...input, at: 300_000 });
  const payload = JSON.parse(review!.summary);
  assert.deepEqual(payload.stageCurrentMethod, {
    workspaceId: staleStage.workspaceId,
    currentMethod: "Sweep upper ridge for supplies",
    methodRevision: 6,
    workspaceRevision: 8,
    stale: true,
  });
  assert.match(payload.note, /verify or replace stale stageCurrentMethod via context__workspace/);
  assert.match(payload.note, /scoped negative findings/);
  assert.deepEqual(staleStage, before, "stage_review must remain read-only and never mutate workspace");
});

test("externalStageProgress relieves construction stall/boredom without fabricating checklist_progress or masking failures/all-blocked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-affect-ext-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 0,
  });
  const openStage = await store.create({
    sessionId: "s",
    horizon: "stage",
    goalKind: "construction",
    summary: "Build 9x9 farm",
    checklist: ["Complete blueprint"],
  });
  const blockedStage = await store.update({
    sessionId: "s",
    workspaceId: openStage.workspaceId,
    expectedRevision: openStage.revision,
    operationId: "block-item",
    checklistOps: [{ op: "mark_blocked", id: openStage.checklist![0]!.id, note: "missing material" }],
  });

  const cases = [
    {
      label: "steady externalStageProgress clears stall counters and avoids same-action boredom",
      workspace: openStage,
      execStatus: "completed" as const,
      externalStageProgress: true,
      expectStalledMs: 0,
      expectRunsSinceProgress: 0,
      expectMaxBoredom: 0.145,
    },
    {
      label: "without externalStageProgress stall clock and boredom accumulate",
      workspace: openStage,
      execStatus: "completed" as const,
      externalStageProgress: false,
      expectStalledMs: 600_000,
      expectRunsSinceProgress: 2,
      expectMinBoredom: 0.18,
    },
    {
      label: "failed execution ignores externalStageProgress and still records execution_failed",
      workspace: openStage,
      execStatus: "failed" as const,
      externalStageProgress: true,
      expectStalledMs: 0,
      expectRunsSinceProgress: 0,
      expectFailureDriver: true,
    },
    {
      label: "all-blocked stage still receives stagnant_run despite externalStageProgress",
      workspace: blockedStage,
      execStatus: "completed" as const,
      externalStageProgress: true,
      expectAllBlockedStagnant: true,
    },
  ] as const;

  for (const row of cases) {
    const subDir = join(dir, row.label.replace(/[^a-z0-9]+/gi, "_"));
    const ctrl = new AffectSessionController({
      sessionDir: subDir,
      sessionKey: "s",
      clock: () => 0,
      config: { enabled: true, overdueStageMinutes: 5, stallOnlineMinutes: 5 },
    });
    const baseRun = {
      workspace: row.workspace,
      hasToolCalls: true,
      isWaiting: false,
      offlineIntervals: [],
      pausedIntervals: [],
      openAgendas: [],
      suspendedStages: [],
    };
    await ctrl.recordRun({ ...baseRun, at: 0 });
    for (let i = 1; i <= 6; i += 1) {
      await ctrl.recordExecution({
        at: i * 100_000,
        skillId: "build.apply_batch",
        status: row.execStatus,
        repetitionDetected: false,
        externalStageProgress: row.externalStageProgress,
        offlineIntervals: [],
        pausedIntervals: [],
      });
    }
    await ctrl.recordRun({
      ...baseRun,
      at: 600_000,
      externalStageProgress: row.externalStageProgress,
    });
    const state = ctrl.readCognitionState(600_000, [], []);
    if ("expectMaxBoredom" in row && row.externalStageProgress) {
      assert.equal(state.stage?.stalledOnlineMs, row.expectStalledMs, row.label);
      assert.equal(state.stage?.runsSinceLastProgress, row.expectRunsSinceProgress, row.label);
      assert.ok(state.vector.boredom <= row.expectMaxBoredom, `${row.label}: boredom=${state.vector.boredom}`);
      assert.ok(
        !(state.recentDrivers ?? []).some((d) => d.kind === "checklist_progress"),
        `${row.label}: must not fabricate checklist_progress`,
      );
      // Verify snapshot reload preserves externalProgress metadata on recent executions.
      const reloaded = new AffectSessionController({
        sessionDir: subDir,
        sessionKey: "s",
        clock: () => 600_000,
        config: { enabled: true, overdueStageMinutes: 5, stallOnlineMinutes: 5 },
      });
      await reloaded.load(600_000);
      assert.equal(reloaded.readCognitionState(600_000, [], []).stage?.stalledOnlineMs, 0, `${row.label}: reload`);
    } else if ("expectMinBoredom" in row) {
      assert.equal(state.stage?.stalledOnlineMs, row.expectStalledMs, row.label);
      assert.equal(state.stage?.runsSinceLastProgress, row.expectRunsSinceProgress, row.label);
      assert.ok(state.vector.boredom >= row.expectMinBoredom, `${row.label}: expected boredom >= ${row.expectMinBoredom}, got ${state.vector.boredom}`);
    } else if ("expectFailureDriver" in row) {
      assert.ok(
        (state.recentDrivers ?? []).some((d) => d.kind === "execution_failed"),
        `${row.label}: expected execution_failed driver`,
      );
      assert.ok(state.vector.frustration > 0, `${row.label}: expected frustration > 0`);
    } else if ("expectAllBlockedStagnant" in row) {
      assert.ok(state.vector.frustration > 0, `${row.label}: all-blocked must still raise frustration`);
    }
  }
});

test("counts abandoned and switched stages toward milestone stall while exempting intentional suspensions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "affect-abandon-churn-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const project = await store.create({
    sessionId: "s",
    horizon: "project",
    milestones: ["Advance primary objective"],
  });
  const baseStage = await store.create({
    sessionId: "s",
    horizon: "stage",
    parentWorkspaceId: project.workspaceId,
    checklist: ["Step 1", "Step 2"],
  });

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly transition: "abandoned" | "switched" | "suspended";
    readonly expectedCountAfter3: number;
    readonly expectDampenedFrustrationRelief: boolean;
  }> = [
    {
      label: "abandoned unfinished stages accumulate milestone stall count and dampen churn relief",
      transition: "abandoned",
      expectedCountAfter3: 3,
      expectDampenedFrustrationRelief: true,
    },
    {
      label: "switched unfinished stages accumulate milestone stall count and dampen churn relief",
      transition: "switched",
      expectedCountAfter3: 3,
      expectDampenedFrustrationRelief: true,
    },
    {
      label: "suspended stages stay exempt from milestone stall count and churn dampening",
      transition: "suspended",
      expectedCountAfter3: 0,
      expectDampenedFrustrationRelief: false,
    },
  ];

  for (const tc of cases) {
    const controller = new AffectSessionController({
      sessionDir: join(dir, tc.transition),
      sessionKey: "s",
      clock: () => 0,
      config: { enabled: true },
    });
    const baseInput = {
      hasToolCalls: true,
      isWaiting: false,
      at: 0,
      offlineIntervals: [],
      pausedIntervals: [],
      openAgendas: [],
      suspendedStages: [],
      parentProject: project,
    };
    if (tc.transition === "switched") {
      await controller.recordRun({ ...baseInput, workspace: { ...baseStage, workspaceId: "ws_switch_0" } });
      for (let i = 1; i <= 3; i++) {
        if (i === 3) {
          await controller.setVector({ energy: 0.8, frustration: 0.4, boredom: 0.3 });
        }
        await controller.recordRun({
          ...baseInput,
          workspace: { ...baseStage, workspaceId: `ws_switch_${i}` },
          previousWorkspace: { ...baseStage, workspaceId: `ws_switch_${i - 1}` },
        });
      }
    } else {
      for (let i = 1; i <= 3; i++) {
        const active = { ...baseStage, workspaceId: `ws_${tc.transition}_${i}` };
        await controller.recordRun({ ...baseInput, workspace: active });
        if (i === 3) {
          await controller.setVector({ energy: 0.8, frustration: 0.4, boredom: 0.3 });
        }
        if (tc.transition === "abandoned") {
          await controller.recordRun({
            ...baseInput,
            workspace: null,
            previousWorkspace: { ...active, lifecycle: "closed" },
          });
        } else {
          await controller.recordRun({
            ...baseInput,
            workspace: { ...active, lifecycle: "suspended" },
          });
        }
      }
    }
    const state = controller.readCognitionState(0, [], []);
    assert.equal(state.stagesCompletedSinceMilestoneProgress, tc.expectedCountAfter3, tc.label);
    if (tc.expectDampenedFrustrationRelief) {
      // prematureAbandon multiplies frustration by 0.90 (0.4 -> 0.36) and leaves boredom at 0.3.
      assert.ok(Math.abs(state.vector.frustration - 0.36) < 1e-6, `${tc.label}: frustration=${state.vector.frustration}`);
      assert.ok(Math.abs(state.vector.boredom - 0.3) < 1e-6, `${tc.label}: boredom=${state.vector.boredom}`);
    } else {
      // Routine suspension applies normal 0.65 frustration relief (0.4 -> 0.26) and -0.05 boredom (0.25).
      assert.ok(Math.abs(state.vector.frustration - 0.26) < 1e-6, `${tc.label}: frustration=${state.vector.frustration}`);
      assert.ok(Math.abs(state.vector.boredom - 0.25) < 1e-6, `${tc.label}: boredom=${state.vector.boredom}`);
    }
  }
});

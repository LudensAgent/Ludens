import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AffectSessionController, classifySignalForAffect, loadStoppedSessionAffect } from "@ludens/composition/affect-controller";
import {
  createAgendaStore,
  type WorkingContext,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludens/core/context-state";
import type { GameSignal } from "@ludens/core/events";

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
  assert.ok(Math.abs(controller.readStatus(0, [], []).vector.frustration - 0.195) < 1e-9, "setback and one stalled run");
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
  assert.ok(Math.abs(beforeTime.vector.frustration - 0.27) < 1e-9,
    "failure, repetition and two stalled streak completions");
  assert.ok(Math.abs(beforeTime.vector.boredom - 0.29) < 1e-9,
    "one stalled run, one repetition and two stalled streak completions");
  assert.match(controller.readOverviewSummary(0, [], []), /recent failures/);
  assert.equal(
    await controller.recordRun({ ...input, at: 300_000, pausedIntervals: [{ from: 0, to: 300_000 }] }),
    undefined,
  );
  assert.equal(await controller.recordRun({ ...input, at: 301_000 }), undefined);
  await controller.recordSignal(signal("fatal", "critical", 500_000), [], []);
  const second = await controller.recordRun({ ...input, at: 600_000 });
  assert.equal(second?.id, "session:s:stage-review:2");
  assert.ok(Math.abs(controller.readStatus(600_000, [], []).vector.frustration - 0.62) < 1e-9,
    "five online minutes, three stalled runs and a second severe setback");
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

test("stage_review reports bounded parent constraints and identifies missing revisit conditions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "affect-constraints-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const project = await store.create({ sessionId: "s", horizon: "project" });
  const stage = await store.create({
    sessionId: "s", horizon: "stage", parentWorkspaceId: project.workspaceId, constraints: [{ text: "Stage only" }],
  });
  const prefix = "L".repeat(160);
  const constraints = [
    { id: "legacy", text: prefix + "extra", appliesWhen: "Gate is closed", evidenceRefs: ["gate"] },
    { id: "current", text: "Limit transfers", appliesWhen: "Quota is low", revisitWhen: "Quota resets", evidenceRefs: [] },
    ...["c3", "c4", "c5", "c6", "c7"].map(id => ({ id, text: "Hold", evidenceRefs: [] })),
  ];
  for (const [label, parentProject, expected] of [
    ["missing parent", null, undefined],
    ["empty parent", project, undefined],
    ["mixed conditions", { ...project, constraints }, [
      { id: "legacy", text: prefix, appliesWhen: "Gate is closed", missingRevisitWhen: true },
      { id: "current", text: "Limit transfers", appliesWhen: "Quota is low", revisitWhen: "Quota resets" },
      ...["c3", "c4", "c5", "c6"].map(id => ({ id, text: "Hold", missingRevisitWhen: true })),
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
    assert.deepEqual(JSON.parse(review.summary).projectConstraints, expected, label);
    assert.deepEqual(parentProject, before, label);
  }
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
  assert.ok(Math.abs(state.vector.boredom - 0.15) < 1e-9, "only the sixth consecutive measure raises boredom");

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
  assert.ok(Math.abs(initial.vector.frustration - 0.03) < 1e-9, "two failures, one repetition and one completion");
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

test("signal throttle and recent execution history survive restart", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-history-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const options = { sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true } };
  const first = new AffectSessionController(options);
  await first.recordSignal(signal("injured"), [], []);
  const restored = new AffectSessionController(options);
  await restored.load();
  await restored.recordSignal(signal("damaged", "normal", 4999), [], []);
  assert.equal(restored.readCognitionState(0, [], []).recentDrivers?.length, 1);
  await restored.recordSignal(signal("hurt", "normal", 5000), [], []);
  await restored.recordSignal(signal("other", "low", 5001), [], []);
  await restored.recordSignal(signal("discovered", "normal", 5001), [], []);
  const snap = restored.readCognitionState(5001, [], []);
  assert.deepEqual(
    snap.recentDrivers?.map((d) => d.kind),
    ["minor_setback", "minor_setback", "novelty"],
  );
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
    for (const workspaceId of ["prior-1", "prior-2", "prior-3", "prior-4"]) {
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

test("short stages accumulate boredom and retain milestone review evidence across restarts", async (t) => {
  const sessionDir = await mkdtemp(join(tmpdir(), "affect-milestones-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const options = { sessionDir, sessionKey: "s", clock: () => 0, config: { enabled: true } };
  let controller = new AffectSessionController(options);
  const store = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
  const project = await store.create({ sessionId: "s", horizon: "project", summary: "Survey", milestones: ["Survey", "Verify"] });
  const stage = await store.create({ sessionId: "s", horizon: "stage", parentWorkspaceId: project.workspaceId,
    summary: "Measure", checklist: ["Measure"] });
  const done = { ...stage, checklist: stage.checklist!.map(item => ({ ...item, status: "done" as const })) };
  const input = { at: 0, hasToolCalls: true, isWaiting: false, offlineIntervals: [], pausedIntervals: [],
    openAgendas: [], suspendedStages: [], parentProject: project };
  for (const [count, satisfaction, boredom] of [
    [1, 0.5, 0], [2, 0.5, 0], [3, 0.25, 0.08], [4, 0.25, 0.16], [5, 0.25, 0.24], [6, 0.25, 0.32],
  ] as const) {
    const workspaceId = `short-${count}`;
    assert.equal(await controller.recordRun({ ...input, workspace: { ...stage, workspaceId } }), undefined, workspaceId);
    await controller.setVector({ satisfaction: 0.25 });
    const review = await controller.recordRun({
      ...input, workspace: null, previousWorkspace: { ...done, workspaceId, lifecycle: "closed" },
    });
    if (count === 5) {
      assert.equal(review?.source, "stage_review", workspaceId);
      const facts = JSON.parse(review.summary);
      assert.deepEqual(facts.triggers, ["milestone_stalled"]);
      assert.equal(facts.reason, "5 stages closed without milestone progress");
      assert.equal(facts.stagesCompletedSinceMilestoneProgress, 5);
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
    assert.equal(summary.includes(`${count} stages closed without milestone progress`), count >= 4, workspaceId);
  }
  await controller.recordRun({ ...input, workspace: stage });
  await controller.setVector({ satisfaction: 0.25 });
  await controller.recordRun({ ...input, workspace: done });
  assert.equal(controller.readStatus(0, [], []).vector.satisfaction, 0.25, "rapid checklist progress");

  const boredomBeforeExec = controller.readStatus(0, [], []).vector.boredom;
  for (const skillId of ["move.explore_toward", "world.inspect_box", "entity.observe", "move.travel_to"]) {
    await controller.recordExecution({
      at: 0, offlineIntervals: [], pausedIntervals: [], skillId, status: "completed", repetitionDetected: false,
    });
  }
  assert.ok(
    Math.abs(controller.readStatus(0, [], []).vector.boredom - boredomBeforeExec) < 1e-9,
    "completed varied executions do not erode accumulated boredom while milestone-stalled",
  );

  const advanced = { ...project, milestones: project.milestones!.map((item, i) =>
    i === 0 ? { ...item, status: "done" as const } : item) };
  await controller.setVector({ satisfaction: 0.25 });
  await controller.recordRun({ ...input, workspace: null, previousWorkspace: { ...done, lifecycle: "closed" }, parentProject: advanced });
  assert.equal(controller.readStatus(0, [], []).vector.satisfaction, 0.8, "closure and observed milestone progress");
  assert.equal(controller.readCognitionState(0, [], []).stagesCompletedSinceMilestoneProgress, 0, "milestone progress resets the count");
  assert.doesNotMatch(controller.readOverviewSummary(0, [], []), /stages closed without milestone progress/);
  const nextStage = { ...stage, workspaceId: "next-stage" };
  await controller.recordRun({ ...input, workspace: nextStage, parentProject: advanced });
  await controller.setVector({ satisfaction: 0.25 });
  await controller.recordRun({ ...input, workspace: { ...done, workspaceId: nextStage.workspaceId }, parentProject: advanced });
  assert.equal(controller.readStatus(0, [], []).vector.satisfaction, 0.4, "ordinary checklist reward resumes");

  const file = join(sessionDir, "affect-state.json");
  const { stagesCompletedSinceMilestoneProgress, milestoneWorkspaceId, ...legacy } = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stagesCompletedSinceMilestoneProgress, 0);
  assert.equal(milestoneWorkspaceId, project.workspaceId);
  await writeFile(file, JSON.stringify(legacy));
  controller = new AffectSessionController(options);
  await controller.load();
  assert.equal(controller.readCognitionState(0, [], []).stagesCompletedSinceMilestoneProgress, 0, "legacy snapshot");
  await controller.setVector({ satisfaction: 0.25 });
  await controller.recordRun({ ...input, workspace: null, previousWorkspace: { ...done, workspaceId: nextStage.workspaceId, lifecycle: "closed" },
    parentProject: { ...project, milestones: project.milestones!.map(m => ({ ...m, status: "done" })) } });
  assert.equal(controller.readStatus(0, [], []).vector.satisfaction, 0.8, "legacy stage closure retains its parent milestone baseline");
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
    ["first", 0, 0, 1, 0.15, 0.25], ["second", 1, 0, 1, 0.15, 0.25],
    ["brief with two runs", 2, 179_999, 2, 0, 0], ["brief with three runs", 2, 179_999, 3, 0.15, 0],
    ["three minutes with two runs", 2, 180_000, 2, 0.15, 0],
    ["long fourth stage", 3, 180_000, 3, 0.15, 0.25], ["long fifth stage", 4, 180_000, 3, 0.15, 0],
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
    await controller.setVector({ satisfaction: 0 }, at);
    const done = { ...workspace, checklist: doneChecklist };
    await controller.recordRun({ ...input, workspace: done, at });
    assert.equal(controller.readStatus(at, [], []).vector.satisfaction, checklistReward, workspaceId);
    await controller.setVector({ satisfaction: 0 }, at);
    await controller.recordRun({ ...input, workspace: null, previousWorkspace: { ...done, lifecycle: "closed" }, at });
    assert.equal(controller.readStatus(at, [], []).vector.satisfaction, closureReward, workspaceId);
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
    { ...good, stagesCompletedSinceMilestoneProgress: -1 },
    { ...good, milestoneWorkspaceId: 3 },
    { ...good, pendingEscalation: "true" },
  ]) {
    const text = JSON.stringify(raw);
    await writeFile(file, text);
    await assert.rejects(() => new AffectSessionController(options).load());
    assert.equal(await readFile(file, "utf8"), text);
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

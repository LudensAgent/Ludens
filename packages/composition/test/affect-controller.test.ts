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
  await controller.recordSignal(signal("actor.death"), [], []);
  const review = await controller.recordRun(input);
  assert.ok(review);
  assert.equal(review.id, "session:s:stage-review:1");
  const facts = JSON.parse(review.summary);
  assert.equal(facts.currentStage.workspaceId, workspace.workspaceId);
  assert.equal(facts.candidateAgendas.length, 6);
  assert.match(facts.reason, /stalled with frustration/);
  assert.equal(facts.recentStages.length, 0);
  assert.equal(controller.readStatus(0, [], []).vector.frustration, 0.35);
  assert.equal(controller.consumeEscalation(), true);
  assert.equal(controller.consumeEscalation(), false);
  for (const status of ["cancelled", "unknown", "failed", "completed", "completed", "completed"]) {
    await controller.recordExecution({
      ...input,
      skillId: "observe",
      status,
      repetitionDetected: status === "failed",
    });
  }
  const beforeTime = controller.readStatus(0, [], []);
  assert.ok(beforeTime.vector.frustration > 0.5, "repetition and failure while stalled");
  assert.ok(beforeTime.vector.boredom > 0.3);
  assert.match(controller.readOverviewSummary(0, [], []), /recent failures/);
  assert.equal(
    await controller.recordRun({ ...input, at: 300_000, pausedIntervals: [{ from: 0, to: 300_000 }] }),
    undefined,
  );
  assert.equal(await controller.recordRun({ ...input, at: 301_000 }), undefined);
  await controller.recordSignal(signal("fatal", "critical", 500_000), [], []);
  const second = await controller.recordRun({ ...input, at: 600_000 });
  assert.equal(second?.id, "session:s:stage-review:2");
  assert.equal(controller.readStatus(600_000, [], []).vector.frustration, 1);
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
  for (let i = 0; i < 12; i++) {
    await restored.recordExecution({
      at: 6000,
      offlineIntervals: [],
      pausedIntervals: [],
      skillId: "observe-" + i,
      status: i === 11 ? "completed" : "failed",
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
  assert.equal(state.stage?.recentExecutionsCount, 10);
  assert.equal(state.stage?.recentFailuresCount, 9);
  assert.equal(state.recentDrivers?.length, 8);
  await restored.recordExecution({
    at: 6001, offlineIntervals: [], pausedIntervals: [], skillId: "observe", status: "unknown", repetitionDetected: true,
  });
  const repeated = restored.readCognitionState(6001, [], []);
  assert.equal(repeated.recentDrivers?.at(-1)?.kind, "repetition_detected");
  assert.equal(repeated.stage?.recentFailuresCount, 9, "an unknown terminal state is not evidence of failure");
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
  await controller.recordRun(input);
  const signalDue = await controller.recordRun(input);
  assert.match(signalDue!.summary, /all 2 remaining items blocked/);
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
    checklist: [{ id: "s1", text: "Collect initial batch", status: "active", updatedAt: 180_000 }],
    milestones: undefined,
  };
  await controller.recordRun({
    ...input,
    workspace: childStage,
    previousWorkspace: legacyProject,
    parentProject: legacyProject,
    at: 180_000,
  });
  const afterSwitch = controller.readCognitionState(180_000, [], []);
  assert.equal(afterSwitch.stage?.workspaceId, "ws_child_stage");
  assert.equal(afterSwitch.stage?.horizon, "stage");
  assert.equal(afterSwitch.stage?.runsSinceLastProgress, 1);
  assert.equal(afterSwitch.recentStages?.at(-1)?.horizon, "project");
  assert.equal(afterSwitch.recentStages?.at(-1)?.outcome, "switched");
  assert.ok(afterSwitch.vector.frustration < frustrationBeforeSwitch);
});

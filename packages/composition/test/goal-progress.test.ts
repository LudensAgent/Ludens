import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { WorkingContext } from "@ludens/core/context-state";
import {
  computeOnlineElapsedMs,
  createGoalProgressTracker,
  extractObservedExecutionActions,
} from "@ludens/composition/goal-progress";

function workspace(overrides: Partial<WorkingContext> = {}): WorkingContext {
  return {
    workspaceId: "ws_stage_1",
    sessionId: "ses_1",
    revision: 1,
    horizon: "stage",
    lifecycle: "open",
    summary: "Working on stage 1",
    summaryRevision: 1,
    summaryUpdatedAt: 1_000,
    goal: "Complete stage 1",
    checklist: [
      { id: "chk_1", text: "Step 1", status: "pending", updatedAt: 1_000 },
      { id: "chk_2", text: "Step 2", status: "pending", updatedAt: 1_000 },
    ],
    lastProgressAt: 1_000,
    findings: [],
    constraints: [],
    uncertainties: [],
    conflicts: [],
    pendingQueries: [],
    decisionRefs: [],
    evidenceRefs: [],
    artifactRefs: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("computeOnlineElapsedMs", () => {
  const cases = [
    {
      name: "returns 0 when to <= from or non-finite",
      from: Number.NaN,
      to: 5_000,
      offline: [],
      expected: 0,
    },
    {
      name: "returns 0 when to equals from",
      from: 5_000,
      to: 5_000,
      offline: [],
      expected: 0,
    },
    {
      name: "subtracts disjoint and overlapping offline intervals",
      from: 1_000,
      to: 11_000,
      offline: [
        { from: 2_000, to: 5_000 },
        { from: 4_000, to: 6_000 },
        { from: 9_000, to: 15_000 },
      ],
      expected: 4_000,
    },
    {
      name: "subtracts open offline interval up to now",
      from: 1_000,
      to: 10_000,
      offline: [{ from: 7_000 }],
      expected: 6_000,
    },
    {
      name: "ignores offline intervals outside [from, to]",
      from: 10_000,
      to: 20_000,
      offline: [
        { from: 0, to: 5_000 },
        { from: 25_000, to: 30_000 },
      ],
      expected: 10_000,
    },
  ] as const;

  for (const tc of cases) {
    it(tc.name, () => {
      assert.equal(
        computeOnlineElapsedMs(tc.from, tc.to, tc.offline),
        tc.expected
      );
    });
  }
});

describe("createGoalProgressTracker", () => {
  it("reports stagnation and deliberate escalation on independent run cooldowns", () => {
    const ws = workspace();
    for (const { label, options, signalRuns, escalationRuns, lastRun } of [
      { label: "defaults", options: {}, signalRuns: [30, 40], escalationRuns: [30, 42], lastRun: 42 },
      { label: "threshold override", options: { stagnationRunsThreshold: 3 }, signalRuns: [3, 13], escalationRuns: [3, 15], lastRun: 15 },
    ]) {
      const tracker = createGoalProgressTracker({ sessionKey: label, ...options });
      assert.equal(tracker.signal(0), undefined, label);
      for (let run = 1; run <= lastRun; run++) {
        const at = run * 1_000;
        tracker.recordRun({ workspace: ws, hasToolCalls: true, at });
        const signal = tracker.signal(at);
        const context = `${label}, run ${run}`;
        assert.equal(signal !== undefined, signalRuns.includes(run), context);
        assert.equal(tracker.consumeEscalation(), escalationRuns.includes(run), context);
        if (signal !== undefined) {
          const facts = JSON.parse(signal.summary);
          assert.equal(facts.fact, "goal_progress_stagnation", context);
          assert.equal(facts.runsSinceLastProgress, run, context);
          assert.equal(
            facts.note,
            "Factual progress report only; the runtime never changes your goal or strategy. Long-range exploration or multi-stage work can legitimately span many runs before a checklist item completes.",
            context
          );
        }
      }
    }
  });

  it("reports prolonged detours and all-blocked stages at their default thresholds", () => {
    for (const { label, ws, threshold, escalates, expectedFacts } of [
      {
        label: "detour",
        ws: workspace({ detour: { reason: "Resupply", startedAt: 1_000 } }),
        threshold: 10,
        escalates: false,
        expectedFacts: { activeDetour: "Resupply", runsInDetour: 10 },
      },
      {
        label: "all blocked",
        ws: workspace({
          lastProgressAt: undefined,
          checklist: [{ id: "chk_1", text: "Step 1", status: "blocked", updatedAt: 1_000 }],
        }),
        threshold: 4,
        escalates: true,
        expectedFacts: { blockedChecklistItems: 1, pendingChecklistItems: 0 },
      },
    ]) {
      const tracker = createGoalProgressTracker({ sessionKey: label });
      tracker.recordRun({ workspace: ws, hasToolCalls: false, at: 1_000 });
      assert.equal(tracker.signal(1_000), undefined, `${label}, before any tool run`);
      assert.equal(tracker.consumeEscalation(), false, `${label}, before any tool run`);
      for (let run = 1; run <= threshold; run++) {
        const at = (run + 1) * 1_000;
        tracker.recordRun({ workspace: ws, hasToolCalls: true, at });
        const context = `${label}, run ${run}`;
        const signal = tracker.signal(at);
        assert.equal(tracker.consumeEscalation(), run === threshold && escalates, context);
        if (run < threshold) {
          assert.equal(signal, undefined, context);
          continue;
        }
        assert.ok(signal, context);
        assert.partialDeepStrictEqual(JSON.parse(signal.summary), {
          fact: "goal_progress_stagnation",
          runsSinceLastProgress: threshold,
          ...expectedFacts,
        }, context);
      }
    }
  });

  it("keeps the stage ledger without stagnation or escalation after its checklist ends", () => {
    for (const terminal of ["done", "dropped"] as const) {
      const tracker = createGoalProgressTracker({
        sessionKey: terminal, stagnationRunsThreshold: 2, detourRunsThreshold: 2, escalationCooldownRuns: 1,
      });
      const ws = workspace({ detour: { reason: "inspect", startedAt: 1_000 } });
      const terminalStage = { ...ws, checklist: ws.checklist!.map((item) => ({ ...item, status: terminal })) };
      for (let i = 1; i <= 5; i++) {
        tracker.recordRun({ workspace: i <= 2 ? ws : terminalStage, hasToolCalls: true, at: i * 1_000 });
        if (i > 2) {
          assert.equal(tracker.signal(i * 1_000), undefined, terminal);
          assert.equal(tracker.consumeEscalation(), false, terminal);
        }
      }
      assert.equal(tracker.runtimeFacts(5_000)?.stageRuns, 5, terminal);
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 6_000 });
      assert.equal(tracker.signal(6_000), undefined, `reopened ${terminal}`);
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 7_000 });
      assert.match(tracker.signal(7_000)?.summary ?? "", /goal_progress_stagnation/, terminal);
    }
  });

  it("measures each workspace visit from first observation, retaining elapsed online time across progress", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "session-ledger" });
    const ws = workspace();
    const progressed = { ...ws, lastProgressAt: 250_000 };
    const project = workspace({ workspaceId: "ws_project", horizon: "project" });
    const cases = [
      ["first observation, older workspace", ws, false, 30_000, 0, 0],
      ["completed tool run", ws, true, 40_000, 10_000, 1],
      ["progress during the same visit", progressed, true, 250_000, 40_000, 2],
      ["snapshot during an open offline interval", progressed, undefined, 360_000, 90_000, 2],
      ["switch to project", project, true, 400_000, 0, 1],
      ["suspend project", { ...project, lifecycle: "suspended" }, false, 410_000, undefined, undefined],
      ["return to original stage", ws, true, 450_000, 0, 1],
    ] as const;
    for (const [label, current, hasToolCalls, at, elapsed, runs] of cases) {
      if (hasToolCalls !== undefined) tracker.recordRun({ workspace: current, hasToolCalls, at });
      const offline = [
        { from: 60_000, to: 240_000 },
        at < 390_000 ? { from: 300_000 } : { from: 300_000, to: 390_000 },
      ];
      const facts = tracker.runtimeFacts(at, offline);
      assert.equal(facts?.stageOnlineMs, elapsed, label);
      assert.equal(facts?.stageRuns, runs, label);
      assert.equal(facts?.stageWorkspaceId, runs === undefined ? undefined : current.workspaceId, label);
    }
  });

  it("tracks active tool runs, excludes offline time, enforces cooldowns, and resets on progress", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "session-1",
      stagnationRunsThreshold: 4,
      signalCooldownRuns: 2,
      escalationCooldownRuns: 4,
    });
    const ws = Object.freeze(workspace({ revision: 5, summaryRevision: 1 }));
    const offline = [{ from: 2 * 60_000, to: 12 * 60_000 }];

    // Runs without tool calls do not increment stagnation count.
    tracker.recordRun({ workspace: ws, hasToolCalls: false, at: 60_000 });
    tracker.recordRun({ workspace: ws, hasToolCalls: false, at: 90_000 });
    assert.equal(tracker.snapshot(120_000)?.runsSinceLastProgress, 0);
    assert.equal(tracker.signal(120_000), undefined);
    assert.equal(tracker.consumeEscalation(), false);

    // 3 runs with tool calls stay below threshold 4.
    for (let i = 1; i <= 3; i += 1) {
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: i * 60_000 });
    }
    assert.equal(tracker.signal(13 * 60_000, offline), undefined);
    assert.equal(tracker.consumeEscalation(), false);

    // 4th run crosses threshold -> emits factual signal (minus 10m offline!) and arms 1 deliberate escalation.
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 15 * 60_000 });
    const sig1 = tracker.signal(15 * 60_000, offline);
    assert.ok(sig1 !== undefined);
    assert.equal(sig1.source, "goal_progress_facts");
    const parsed1 = JSON.parse(sig1.summary);
    assert.equal(parsed1.fact, "goal_progress_stagnation");
    assert.equal(parsed1.runsSinceLastProgress, 4);
    assert.equal(parsed1.onlineMinutesSinceProgress, 5);
    assert.equal(parsed1.staleSummaryRevisionLag, 4);
    assert.equal(tracker.consumeEscalation(), true);
    assert.equal(tracker.consumeEscalation(), false);

    // Cooldown suppresses 5th run; 6th run emits again (cooldown = 2), escalation re-arms at run 8.
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 16 * 60_000 });
    assert.equal(tracker.signal(16 * 60_000, offline), undefined);
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 17 * 60_000 });
    assert.ok(tracker.signal(17 * 60_000, offline) !== undefined);
    assert.equal(tracker.consumeEscalation(), false);
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 17.5 * 60_000 });
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 17.8 * 60_000 });
    assert.equal(tracker.consumeEscalation(), true);

    // Completing one milestone or checklist item resets counters cleanly.
    const milestoneProgressed = workspace({
      revision: 6,
      lastProgressAt: 18 * 60_000,
      milestones: [
        { id: "ms_1", title: "Milestone 1", status: "done", updatedAt: 18 * 60_000 },
      ],
    });
    tracker.recordRun({
      workspace: milestoneProgressed,
      hasToolCalls: true,
      at: 18 * 60_000,
    });
    assert.equal(tracker.snapshot(18 * 60_000)?.runsSinceLastProgress, 0);
    assert.equal(tracker.signal(18 * 60_000), undefined);
    assert.equal(tracker.consumeEscalation(), false);
  });

  it("surfaces independent detour-threshold signals, handles empty summaries, workspace switch detour reset, suspended lifecycle, and reset()", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "session-3",
      stagnationRunsThreshold: 10,
      detourRunsThreshold: 2,
      allBlockedRunsThreshold: 5,
    });
    assert.equal(tracker.runtimeFacts(1_000), undefined);

    const wsA = workspace({
      workspaceId: "ws_a",
      summary: "",
      detour: { reason: "Detour A", startedAt: 10_000 },
    });
    tracker.recordRun({ workspace: wsA, hasToolCalls: true, at: 20_000 });
    assert.equal(tracker.snapshot(20_000)?.staleSummaryLag, 0);
    assert.equal(tracker.signal(20_000), undefined);
    tracker.recordRun({ workspace: wsA, hasToolCalls: true, at: 30_000 });
    const detourSig = tracker.signal(30_000);
    assert.ok(detourSig !== undefined);
    assert.equal(JSON.parse(detourSig.summary).runsInDetour, 2);

    // Switching workspaces resets runsInDetour even if detour.startedAt is identical.
    const wsB = workspace({
      workspaceId: "ws_b",
      detour: { reason: "Detour B", startedAt: 10_000 },
    });
    tracker.recordRun({ workspace: wsB, hasToolCalls: true, at: 40_000 });
    assert.equal(tracker.snapshot(40_000)?.runsInDetour, 1);

    // Non-open lifecycle clears tracked state.
    tracker.recordRun({
      workspace: { ...wsB, lifecycle: "suspended" },
      hasToolCalls: true,
      at: 50_000,
    });
    assert.equal(tracker.snapshot(50_000), undefined);
    assert.deepEqual(tracker.runtimeFacts(50_000), { recentUnfinishedSwitches: 1, switchWindowRuns: 30 });

    // Explicit reset() clears active tracked state.
    tracker.recordRun({ workspace: wsB, hasToolCalls: true, at: 60_000 });
    assert.ok(tracker.snapshot(60_000) !== undefined);
    tracker.reset();
    assert.equal(tracker.snapshot(60_000), undefined);
  });

  it("arms one-shot deliberate escalation on empty-stage transition and project workspace initiation without spamming", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "session-plan" });

    // A session that has never opened a workspace keeps its default trigger mode.
    tracker.recordRun({ workspace: null, hasToolCalls: true, at: 10_000 });
    assert.equal(tracker.consumeEscalation(), false);

    // Entering a horizon:'project' workspace arms one deliberate run for project chartering.
    const proj = workspace({ workspaceId: "ws_proj_1", horizon: "project" });
    tracker.recordRun({ workspace: proj, hasToolCalls: true, at: 20_000 });
    assert.equal(tracker.consumeEscalation(), true);
    assert.equal(tracker.consumeEscalation(), false);
    tracker.recordRun({ workspace: proj, hasToolCalls: true, at: 30_000 });
    assert.equal(tracker.consumeEscalation(), false);

    // Opening a stage does not re-arm; closing/suspending that stage arms deliberate once, then stops re-arming.
    const stage = workspace({ workspaceId: "ws_stage_2", horizon: "stage" });
    tracker.recordRun({ workspace: stage, hasToolCalls: true, at: 40_000 });
    assert.equal(tracker.consumeEscalation(), false);
    tracker.recordRun({ workspace: null, hasToolCalls: true, at: 50_000 });
    assert.equal(tracker.consumeEscalation(), true);
    assert.equal(tracker.consumeEscalation(), false);
    tracker.recordRun({ workspace: null, hasToolCalls: true, at: 60_000 });
    assert.equal(tracker.consumeEscalation(), false);
  });

  it("surfaces all-blocked stagnation early and tracks online detour age without mutating workspace", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "session-2",
      stagnationRunsThreshold: 8,
      detourRunsThreshold: 3,
      allBlockedRunsThreshold: 2,
    });
    const ws = Object.freeze(
      workspace({
        checklist: [
          { id: "chk_1", text: "Step 1", status: "blocked", updatedAt: 2_000 },
        ],
        detour: {
          reason: "Resupply gear",
          startedAt: 10_000,
        },
      })
    );
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 70_000 });
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 130_000 });
    assert.equal(tracker.consumeEscalation(), true);
    const sig = tracker.signal(7 * 60_000, [{ from: 2 * 60_000, to: 4 * 60_000 }]);
    assert.ok(sig !== undefined);
    const parsed = JSON.parse(sig.summary);
    assert.equal(parsed.blockedChecklistItems, 1);
    assert.equal(parsed.pendingChecklistItems, 0);
    assert.equal(parsed.activeDetour, "Resupply gear");
    assert.equal(parsed.detourOnlineMinutes, 5);

    const facts = tracker.runtimeFacts(7 * 60_000, [
      { from: 2 * 60_000, to: 4 * 60_000 },
    ]);
    assert.equal(facts?.runsSinceLastProgress, 2);
    assert.equal(facts?.detourOnlineMs, 5 * 60_000 - 10_000);

    // Closing or removing active workspace clears tracker state.
    tracker.recordRun({ workspace: null, hasToolCalls: true, at: 8 * 60_000 });
    assert.equal(tracker.snapshot(8 * 60_000), undefined);
  });

  it("tracks activeStageRuns and detects unfinished stage-switching thrashing within the default 30-run window while exempting survival_urgent and blocked stages", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "session-switch",
      signalCooldownRuns: 4,
      escalationCooldownRuns: 8,
    });

    const stage = (id: string, overrides: Partial<WorkingContext> = {}) =>
      workspace({
        workspaceId: id,
        checklist: [{ id: "chk_1", text: "Do step", status: "pending", updatedAt: 1_000 }],
        ...overrides,
      });

    // Run 1 on stage A.
    tracker.recordRun({ workspace: stage("ws_a"), hasToolCalls: true, at: 1_000 });
    assert.equal(tracker.runtimeFacts(2_000)?.activeStageRuns, 1);
    assert.equal(tracker.runtimeFacts(2_000)?.recentUnfinishedSwitches, 0);

    // Run 2: survival_urgent switch to stage B does NOT count toward thrashing.
    tracker.recordRun({
      workspace: stage("ws_b", { switchKind: "survival_urgent" }),
      hasToolCalls: true,
      at: 3_000,
    });
    assert.equal(tracker.runtimeFacts(4_000)?.activeStageRuns, 1);
    assert.equal(tracker.runtimeFacts(4_000)?.recentUnfinishedSwitches, 0);

    // Run 3: switch #1 (reprioritize) -> ws_c.
    tracker.recordRun({
      workspace: stage("ws_c", { switchKind: "reprioritize" }),
      hasToolCalls: true,
      at: 5_000,
    });
    assert.equal(tracker.runtimeFacts(6_000)?.recentUnfinishedSwitches, 1);
    assert.equal(tracker.consumeEscalation(), false);

    // Run 4: switch #2 (prerequisite) -> ws_d.
    tracker.recordRun({
      workspace: stage("ws_d", { switchKind: "prerequisite" }),
      hasToolCalls: true,
      at: 7_000,
    });
    assert.equal(tracker.runtimeFacts(8_000)?.recentUnfinishedSwitches, 2);
    assert.equal(tracker.consumeEscalation(), false);

    // Run 5: switch #3 -> ws_e hits thrashing threshold (3 switches within 30 runs).
    tracker.recordRun({
      workspace: stage("ws_e", { switchKind: "reprioritize" }),
      hasToolCalls: true,
      at: 9_000,
    });
    assert.equal(tracker.runtimeFacts(10_000)?.recentUnfinishedSwitches, 3);
    assert.equal(tracker.runtimeFacts(10_000)?.switchWindowRuns, 30);
    assert.equal(tracker.consumeEscalation(), true);
    const sig = tracker.signal(10_000);
    assert.ok(sig !== undefined);
    const parsed = JSON.parse(sig.summary) as Record<string, unknown>;
    assert.equal(parsed.fact, "goal_switching_thrashing");
    assert.equal(parsed.recentUnfinishedSwitches, 3);
    assert.equal(parsed.switchWindowRuns, 30);
    assert.equal(
      parsed.note,
      "Factual switching report only. The runtime never changes your goal or strategy. Brief side-trips (such as resupplying, clearing inventory, or short detours) can be tracked with setDetour and anchors while keeping the unfinished stage active."
    );

    // Switching away from an all-blocked stage does NOT add to thrashing count.
    const blockedStage = stage("ws_e", {
      checklist: [{ id: "chk_1", text: "Blocked step", status: "blocked", updatedAt: 11_000 }],
    });
    tracker.recordRun({ workspace: blockedStage, hasToolCalls: true, at: 11_000 });
    tracker.recordRun({
      workspace: stage("ws_f", { switchKind: "blocked" }),
      hasToolCalls: true,
      at: 12_000,
    });
    assert.equal(tracker.runtimeFacts(12_500)?.recentUnfinishedSwitches, 3);

    // Advancing 20 more runs on ws_f keeps old switches inside the 30-run window;
    // 10 additional runs (30 total) expire them cleanly out of the 30-run window.
    for (let i = 0; i < 20; i += 1) {
      tracker.recordRun({
        workspace: stage("ws_f"),
        hasToolCalls: true,
        at: 13_000 + i * 1_000,
      });
    }
    assert.equal(tracker.runtimeFacts(33_000)?.recentUnfinishedSwitches, 3);
    for (let i = 20; i < 30; i += 1) {
      tracker.recordRun({
        workspace: stage("ws_f"),
        hasToolCalls: true,
        at: 13_000 + i * 1_000,
      });
    }
    assert.equal(tracker.runtimeFacts(50_000)?.recentUnfinishedSwitches, 0);

    // Project workspaces keep activeStageRuns at 0 and switching away from a project never counts as an unfinished stage switch.
    const proj = workspace({
      workspaceId: "ws_proj",
      horizon: "project",
      checklist: undefined,
      milestones: [{ id: "ms_1", title: "Milestone 1", status: "pending", updatedAt: 41_000 }],
    });
    tracker.recordRun({ workspace: proj, hasToolCalls: true, at: 41_000 });
    assert.equal(tracker.runtimeFacts(42_000)?.activeStageRuns, 0);
    tracker.recordRun({ workspace: stage("ws_g"), hasToolCalls: true, at: 43_000 });
    assert.equal(tracker.runtimeFacts(44_000)?.activeStageRuns, 1);
    assert.equal(tracker.runtimeFacts(44_000)?.recentUnfinishedSwitches, 0);
  });

  it("counts switches across suspension and allows one urgent exemption per sliding window", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "switches", switchWindowRuns: 5, thrashingSwitchesThreshold: 2 });
    const a = workspace({ workspaceId: "a" });
    const urgent = (workspaceId: string) => workspace({ workspaceId, switchKind: "survival_urgent" });
    const run = (at: number, current: WorkingContext | null, previousWorkspace?: WorkingContext) =>
      tracker.recordRun({ at, hasToolCalls: true, workspace: current, previousWorkspace });
    run(1, a);
    run(2, null, { ...a, lifecycle: "suspended" });
    tracker.consumeEscalation();
    run(3, urgent("b"));
    assert.equal(tracker.snapshot(3)?.recentUnfinishedSwitches, 0, "first urgent switch across a gap");
    run(4, { ...urgent("b"), lifecycle: "suspended" });
    run(5, urgent("b"));
    assert.equal(tracker.snapshot(5)?.recentUnfinishedSwitches, 0, "resuming the same stage");
    tracker.consumeEscalation();
    tracker.recordRun({ at: 5, workspace: null, hasToolCalls: false, previousWorkspace: { ...urgent("b"), lifecycle: "suspended" } });
    assert.equal(tracker.consumeEscalation(), true, "empty workspace planning hint");
    run(6, urgent("c"));
    assert.equal(tracker.snapshot(6)?.recentUnfinishedSwitches, 1, "second urgent switch");
    assert.equal(tracker.consumeEscalation(), false);
    run(7, urgent("d"));
    assert.equal(tracker.consumeEscalation(), true);
    assert.equal(JSON.parse(tracker.signal(7)!.summary).fact, "goal_switching_thrashing");
    run(8, urgent("e"));
    assert.equal(tracker.snapshot(8)?.recentUnfinishedSwitches, 2, "exemption becomes available at the window boundary");
    run(9, null, { ...urgent("e"), lifecycle: "closed",
      checklist: [{ id: "step", text: "Measure", status: "done", updatedAt: 9 }] });
    assert.deepEqual(tracker.runtimeFacts(9), { recentUnfinishedSwitches: 2, switchWindowRuns: 5 });
    run(10, workspace({ workspaceId: "f" }));
    assert.equal(tracker.snapshot(10)?.recentUnfinishedSwitches, 2, "final checklist closed in the outgoing run");
    run(11, null);
    run(12, workspace({ workspaceId: "g" }));
    assert.equal(tracker.snapshot(12)?.recentUnfinishedSwitches, 1, "ordinary switch after a gap");
    tracker.reset();
    assert.equal(tracker.runtimeFacts(12), undefined);
  });

  it("reports completed stages against their parent milestones across empty runs, with a separate signal cooldown", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "milestones", signalCooldownRuns: 2 });
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "m1", title: "Measure", status: "pending", updatedAt: 0 },
      { id: "m2", title: "Verify", status: "pending", updatedAt: 0 },
      { id: "m3", title: "Archived", status: "dropped", updatedAt: 0 },
    ] });
    const stage = (id: string) => workspace({ workspaceId: id, parentWorkspaceId: "project" });
    const closed = (id: string) => workspace({ ...stage(id), lifecycle: "closed",
      checklist: [{ id: "c", text: "Record", status: "done", updatedAt: 0 }] });
    const run = (at: number, current: WorkingContext | null, previousWorkspace?: WorkingContext, parentProject = project) =>
      tracker.recordRun({ at, hasToolCalls: true, workspace: current, previousWorkspace, parentProject });
    run(1, stage("a"));
    run(2, null, closed("a"));
    assert.deepEqual(tracker.runtimeFacts(2), { stagesCompletedSinceMilestoneProgress: 1, pendingProjectMilestones: 2 });
    tracker.recordRun({ at: 3, workspace: null, hasToolCalls: false });
    run(4, stage("b"));
    run(5, stage("c"), closed("b"));
    assert.equal(tracker.snapshot(5)?.stagesCompletedSinceMilestoneProgress, 2);
    assert.equal(tracker.signal(5), undefined);
    run(6, null, closed("c"));
    const signal = tracker.signal(6);
    assert.equal(signal?.source, "goal_progress_facts");
    const facts = JSON.parse(signal!.summary);
    assert.equal(facts.fact, "project_milestone_stagnation");
    assert.equal(facts.projectWorkspaceId, "project");
    assert.equal(facts.stagesCompletedSinceMilestoneProgress, 3);
    assert.equal(facts.pendingProjectMilestones, 2);
    assert.equal(tracker.signal(6), undefined, "no duplicate on another read");
    run(7, stage("d"));
    assert.equal(tracker.signal(7), undefined, "cooldown survives a stage switch");
    run(8, stage("e"), closed("d"));
    assert.equal(JSON.parse(tracker.signal(8)!.summary).stagesCompletedSinceMilestoneProgress, 4);

    const advanced = { ...project, milestones: project.milestones!.map((m, i) => i === 0 ? { ...m, status: "done" as const } : m) };
    run(9, null, closed("e"), advanced);
    assert.equal(tracker.runtimeFacts(9), undefined, "milestone progress on closure resets the count");
    assert.equal(tracker.signal(9), undefined);
    run(10, stage("f"), undefined, advanced);
    run(11, stage("g"), closed("f"), advanced);
    assert.equal(tracker.snapshot(11)?.pendingProjectMilestones, 1);
    run(12, workspace({ workspaceId: "other-stage", parentWorkspaceId: "other" }), closed("g"), { ...project, workspaceId: "other" });
    assert.equal(tracker.snapshot(12)?.stagesCompletedSinceMilestoneProgress, undefined, "new parent starts at zero");
    tracker.reset();
    assert.equal(tracker.runtimeFacts(12), undefined);
  });

  it("counts only stage closures with no pending or blocked work while a parent milestone is pending", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "closure-evidence" });
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "m", title: "Verify", status: "pending", updatedAt: 0 },
    ] });
    const stage = (workspaceId: string) => workspace({ workspaceId, parentWorkspaceId: "project" });
    let at = 0;
    for (const [id, lifecycle, status, pending, count] of [
      ["still open", "open", "done", true, undefined], ["suspended", "suspended", "done", true, undefined],
      ["blocked", "closed", "blocked", true, undefined], ["unfinished", "closed", "pending", true, undefined],
      ["first completed", "closed", "done", true, 1], ["milestone dropped", "closed", "done", false, undefined],
      ["pending again", "closed", "done", true, 2],
    ] as const) {
      const parentProject = pending ? project : { ...project, milestones: project.milestones!.map(m => ({ ...m, status: "dropped" as const })) };
      const current = stage(id);
      tracker.recordRun({ at: ++at, workspace: current, parentProject, hasToolCalls: true });
      tracker.recordRun({ at: ++at, workspace: null, parentProject, hasToolCalls: true,
        previousWorkspace: { ...current, lifecycle, checklist: [{ id: "step", text: "Measure", status, updatedAt: at }] } });
      assert.equal(tracker.runtimeFacts(at)?.stagesCompletedSinceMilestoneProgress, count, id);
    }
  });

  it("treats active checklist items as actionable unfinished work (not allBlocked)", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "session-active-item",
      allBlockedRunsThreshold: 2,
      stagnationRunsThreshold: 8,
    });
    const ws = workspace({
      checklist: [
        { id: "chk_1", text: "Active step", status: "active", updatedAt: 1_000 },
        { id: "chk_2", text: "Blocked step", status: "blocked", updatedAt: 1_000 },
      ],
    });
    for (let i = 1; i <= 4; i += 1) {
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 1_000 + i * 1_000 });
    }
    const snap = tracker.snapshot(6_000);
    assert.equal(snap?.pendingCount, 1);
    assert.equal(snap?.blockedCount, 1);
    assert.equal(tracker.consumeEscalation(), false);
    assert.equal(tracker.signal(6_000), undefined);
  });

  it("tracks method revisions and top repeated actions since last progress and resets on checklist completion", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "session-method-effort" });
    const baseWs = workspace({
      currentMethod: "try path A",
      currentMethodRevision: 1,
      checklist: [
        { id: "chk_1", text: "Collect resource", status: "active", updatedAt: 1_000 },
        { id: "chk_2", text: "Craft gear", status: "pending", updatedAt: 1_000 },
      ],
    });
    tracker.recordRun({ workspace: baseWs, hasToolCalls: true, at: 2_000 });
    tracker.recordAction("move.explore_toward");
    tracker.recordAction("move.explore_toward");
    tracker.recordAction("world.inspect_box");
    tracker.recordAction("move.explore_toward");
    tracker.recordAction("entity.observe");
    tracker.recordAction("chat.send");
    tracker.recordAction("   ");

    tracker.recordRun({
      workspace: { ...baseWs, revision: 2, currentMethod: "try path B", currentMethodRevision: 2 },
      hasToolCalls: true,
      at: 3_000,
    });
    tracker.recordRun({
      workspace: { ...baseWs, revision: 3, currentMethod: "try path C", currentMethodRevision: 3 },
      hasToolCalls: true,
      at: 4_000,
    });

    const facts = tracker.runtimeFacts(4_000);
    assert.equal(facts?.methodRevisionsSinceProgress, 2);
    assert.deepEqual(facts?.recentActionCounts, [
      { action: "move.explore_toward", count: 3 },
      { action: "chat.send", count: 1 },
      { action: "entity.observe", count: 1 },
    ]);

    // Completing a checklist item resets both counters.
    tracker.recordRun({
      workspace: {
        ...baseWs,
        revision: 4,
        lastProgressAt: 5_000,
        checklist: [
          { id: "chk_1", text: "Collect resource", status: "done", updatedAt: 5_000 },
          { id: "chk_2", text: "Craft gear", status: "active", updatedAt: 5_000 },
        ],
      },
      hasToolCalls: true,
      at: 5_000,
    });
    const afterProgress = tracker.runtimeFacts(5_000);
    assert.equal(afterProgress?.methodRevisionsSinceProgress, undefined);
    assert.equal(afterProgress?.recentActionCounts, undefined);

    // Action tracking bounds unique keys at 64.
    for (let i = 0; i < 70; i += 1) {
      tracker.recordAction(`skill_${String(i).padStart(2, "0")}`);
    }
    tracker.recordAction("skill_69");
    assert.deepEqual(tracker.runtimeFacts(5_000)?.recentActionCounts, [
      { action: "skill_00", count: 1 },
      { action: "skill_01", count: 1 },
      { action: "skill_02", count: 1 },
    ]);
  });

  it("extractObservedExecutionActions never attributes unexecuted planned sequence steps on failure or cancellation", () => {
    const single = {
      root: { namespace: "minecraft.java", skillId: "move.explore_toward" },
      nodes: [{ ref: { namespace: "minecraft.java", skillId: "move.explore_toward" } }],
    };
    const sequence = {
      root: { namespace: "ludens.sequence", skillId: "seq-1" },
      nodes: [
        { ref: { namespace: "ludens.sequence", skillId: "seq-1" } },
        { ref: { namespace: "minecraft.java", skillId: "move.travel_to" } },
        { ref: { namespace: "minecraft.java", skillId: "block.excavate" } },
      ],
    };
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly desc: typeof single;
      readonly status: "completed" | "failed" | "cancelled";
      readonly expected: readonly string[];
    }> = [
      { label: "completed single skill", desc: single, status: "completed", expected: ["move.explore_toward"] },
      { label: "failed single skill", desc: single, status: "failed", expected: ["move.explore_toward"] },
      { label: "completed sequence records executed steps", desc: sequence, status: "completed", expected: ["move.travel_to", "block.excavate"] },
      { label: "failed sequence does not attribute unexecuted planned steps", desc: sequence, status: "failed", expected: ["skill__sequence"] },
      { label: "cancelled sequence does not attribute unexecuted planned steps", desc: sequence, status: "cancelled", expected: ["skill__sequence"] },
    ];
    for (const c of cases) {
      assert.deepEqual(extractObservedExecutionActions(c.desc, c.status), c.expected, c.label);
    }
  });
});

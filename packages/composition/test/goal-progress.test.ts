import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { WorkingContext } from "@ludens/core/context-state";
import {
  computeOnlineElapsedMs,
  createGoalProgressTracker,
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
    assert.equal(tracker.runtimeFacts(50_000), undefined);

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
});

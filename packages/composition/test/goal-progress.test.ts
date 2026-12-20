import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { WorkingContext } from "@ludensagent/core/context-state";
import {
  STANDALONE_APPROACH_SCOPE_ID,
  computeOnlineElapsedMs,
  createGoalProgressTracker,
  isMovementAction,
  parseExplorationLedgerFile,
  type WorldLedger,
  extractObservedExecutionActions,
} from "@ludensagent/composition/goal-progress";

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

describe("project approach expenditure", () => {
  const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
    { id: "m1", status: "active", title: "First milestone", updatedAt: 0 },
  ] });
  const child = (workspaceId: string, goalKind?: WorkingContext["goalKind"]) =>
    workspace({ workspaceId, goalKind, parentWorkspaceId: project.workspaceId });
  const finishChild = (tracker: ReturnType<typeof createGoalProgressTracker>, parentProject: WorkingContext,
    at: number, goalKind: WorkingContext["goalKind"] = "general") => {
    const stage = { ...child(`stage-${at}`, goalKind), parentWorkspaceId: parentProject.workspaceId };
    tracker.observeWorld({ workspace: stage, parentProject, at });
    tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" },
      parentProject, at: at + 10, hasToolCalls: true });
  };

  it("accounts for each observed visit and distinct detour, then counts a child once on closure", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "cross-stage" });
    const gaps = { offlineIntervals: [{ from: 10, to: 25 }], pausedIntervals: [{ from: 20, to: 30 }] };
    const gather = { ...child("g"), detour: { reason: "resupply", startedAt: 0 } };
    const produce = { ...child("p", "production"), detour: { reason: "inspect", startedAt: 75 } };
    const explore = child("e", "exploration");
    const run = (at: number, current: WorkingContext | null, previousWorkspace?: WorkingContext) =>
      tracker.recordRun({ at, workspace: current, previousWorkspace, parentProject: project, hasToolCalls: true, ...gaps });
    const terminal = (ws: WorkingContext): WorkingContext => ({ ...ws, lifecycle: "closed" });
    tracker.recordSetback();
    run(0, gather);
    tracker.recordAction("resource.gather");
    tracker.recordExecution({ actions: ["navigate"], status: "completed", startedAt: 0, endedAt: 35, ...gaps });
    assert.equal(tracker.readApproachLedger(35, gaps.offlineIntervals, gaps.pausedIntervals)?.totalOnlineMs, 15);
    run(35, gather);
    tracker.recordSetback();
    run(40, explore, { ...gather, lifecycle: "suspended" });
    run(44, { ...explore, detour: { reason: "inspect", startedAt: 42 } });
    run(48, { ...explore, detour: { reason: "inspect", startedAt: 42 } });
    run(50, explore);
    run(60, gather, { ...explore, lifecycle: "suspended" });
    run(70, produce, terminal(gather));
    run(80, produce);
    run(90, explore, terminal(produce));
    run(100, null, terminal(explore));
    run(100, null, terminal(explore));
    tracker.recordSetback();
    const expected = {
      projectWorkspaceId: "project", targetMilestoneId: "m1", closedStagesWithoutMilestone: 3,
      stagesSinceLastRetrospective: 3, totalOnlineMs: 80, reworkAndUpkeepOnlineMs: 58,
      totalMovementOnlineMs: 15, totalKnownCommuteM: 0, detourCount: 3, setbackCount: 2,
      byGoalKind: { gathering: { stages: 1, onlineMs: 30 }, production: { stages: 1, onlineMs: 20 },
        exploration: { stages: 1, onlineMs: 30 } },
      recentStages: [
        { workspaceId: "g", goalKind: "gathering", goal: "Complete stage 1", onlineMs: 30, closed: true },
        { workspaceId: "e", goalKind: "exploration", goal: "Complete stage 1", onlineMs: 30, closed: true },
        { workspaceId: "p", goalKind: "production", goal: "Complete stage 1", onlineMs: 20, closed: true },
      ],
      topLosses: [],
    };
    assert.deepEqual(tracker.readApproachLedger(), expected);
    assert.deepEqual(tracker.runtimeFacts(100, gaps.offlineIntervals, gaps.pausedIntervals)?.approachLedgerFact, expected);
  });

  it("ranks cumulative verified losses across children and uses fresh carried and stored holdings for runway", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "approach-costs" });
    const stock = (fuel: number, amber: number, bravo: number, wear: number): WorldLedger => ({
      carriedCounts: new Map(Object.entries({ fuel, amber, bravo, zeta: bravo, tool: 1 })),
      carriedDurability: new Map([["tool", { remaining: wear, maximum: 30, stacks: 1 }]]),
      verifiedStorageCounts: new Map([["fuel", 3], ["tool", 1]]),
      verifiedStorageDurability: new Map([["tool", { remaining: 10, maximum: 30, stacks: 1 }]]),
    });
    const readings = [stock(25, 12, 10, 29), stock(21, 8, 6, 23), stock(17, 5, 3, 17), stock(13, 4, 2, 11)];
    for (const [i, kind] of (["gathering", "production", "exploration"] as const).entries()) {
      const stage = child(kind, kind);
      tracker.observeWorld({ workspace: stage, parentProject: project, at: i * 10, worldLedger: readings[i] });
      tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" }, parentProject: project,
        at: i * 10 + 10, hasToolCalls: true, worldLedger: readings[i + 1] });
    }
    assert.deepEqual(tracker.readApproachLedger()?.topLosses, [
      { resource: "tool", kind: "durability", totalConsumed: 18, meanPerStage: 6, verifiedStageRunway: 3.5 },
      { resource: "fuel", kind: "count", totalConsumed: 12, meanPerStage: 4, verifiedStageRunway: 4 },
      { resource: "amber", kind: "count", totalConsumed: 8, meanPerStage: 2.67, verifiedStageRunway: 1.5 },
      { resource: "bravo", kind: "count", totalConsumed: 8, meanPerStage: 2.67, verifiedStageRunway: 0.7 },
    ]);
    const resumed = createGoalProgressTracker({ sessionKey: "fresh-holdings", initialApproachLedger: tracker.exportExplorationLedger(30).approachLedger });
    assert.deepEqual(resumed.readApproachLedger()?.topLosses.map(loss => [loss.totalConsumed, loss.verifiedStageRunway]),
      [[18, undefined], [12, undefined], [8, undefined], [8, undefined]]);
    for (const [label, gaps] of [
      ["offline", { offlineIntervals: [{ from: 31 }] }],
      ["paused", { pausedIntervals: [{ from: 31 }] }],
    ] as const) {
      assert.ok(tracker.readApproachLedger(32, "offlineIntervals" in gaps ? gaps.offlineIntervals : [],
        "pausedIntervals" in gaps ? gaps.pausedIntervals : [])?.topLosses.every(loss => loss.verifiedStageRunway === undefined), label);
    }
  });

  it("withholds unverified deltas and runway across partial reads and changes in coverage", () => {
    const stage = child("measured", "general");
    const stock = (count: number, remaining: number, key = "box"): WorldLedger => {
      const counts = new Map([["tool", 2]]);
      const durability = new Map([["tool", { remaining: 30, maximum: 100, stacks: 1 }]]);
      return { carriedCounts: new Map([["tool", count]]),
        carriedDurability: new Map([["tool", { remaining, maximum: 100, stacks: 1 }]]),
        carriedDurabilityCoveredCounts: new Map([["tool", count]]), verifiedStorageCounts: counts,
        verifiedStorageDurability: durability, verifiedContainers: new Map([[key, {
          counts, durability, durabilityCoveredCounts: new Map([["tool", 2]]),
        }]]) };
    };
    const known = stock(2, 40);
    for (const [label, sample, gaps, countRunway, wearRunway] of [
      ["incomplete storage", { ...stock(0, 0), storageComplete: false }, {}, undefined, undefined],
      ["partial carried wear", { ...stock(2, 20), carriedDurabilityCoveredCounts: undefined }, {}, 4, undefined],
      ["copy coverage without a wear reading", { ...known, carriedDurability: new Map() }, {}, 4, undefined],
      ["partial container wear", { ...stock(2, 20), verifiedContainers: new Map([["box", {
        counts: known.verifiedStorageCounts!, durability: known.verifiedStorageDurability!,
      }]]) }, {}, 4, undefined],
      ["missing stored wear total", { ...known, verifiedStorageDurability: undefined }, {}, 4, undefined],
      ["missing stored count total", { ...known, verifiedStorageCounts: undefined }, {}, undefined, 3.5],
      ["unknown carried inventory", { partialCarriedCounts: new Map([["tool", 1]]) }, {}, undefined, undefined],
      ["unknown carried wear", { ...known, carriedDurability: undefined }, {}, 4, undefined],
      ["different verified container", stock(1, 20, "other"), {}, 3, 2.5],
      ["paused relocation", stock(1, 20), { pausedIntervals: [{ from: 11, to: 19 }] }, 3, 2.5],
      ["offline relocation", stock(1, 20), { offlineIntervals: [{ from: 11, to: 19 }] }, 3, 2.5],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label });
      for (const [at, reading] of [[0, stock(3, 60)], [10, known], [20, sample]] as const) {
        tracker.observeWorld({ workspace: stage, parentProject: project, at, worldLedger: reading, ...gaps });
      }
      assert.deepEqual(tracker.readApproachLedger()?.topLosses.map(loss => [loss.kind, loss.totalConsumed, loss.verifiedStageRunway]),
        [["durability", 20, wearRunway], ["count", 1, countRunway]], label);
    }
  });

  it("carries project-wide online time, approach switches, and setbacks across approach renames until a milestone completes", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "project-continuity",
      macroRetrospectiveMinOnlineMs: 1_000,
      macroRetrospectiveCooldownOnlineMs: 1_000,
    });
    const projectWith = (approachId: string, done = false): WorkingContext => ({
      ...project,
      approach: { id: approachId, summary: `Approach ${approachId}`, targetMilestoneId: "m1", declaredAt: 0 },
      milestones: [
        { id: "m1", title: "Milestone 1", status: done ? "done" : "active", updatedAt: 0 },
        { id: "m2", title: "Milestone 2", status: "pending", updatedAt: 0 },
      ],
    });
    const stage1 = child("s1", "exploration");
    const stage2 = child("s2", "construction");
    const stage3 = child("s3", "gathering");

    // Approach 1: 600ms + 2 setbacks on s1
    tracker.recordRun({ at: 0, workspace: stage1, parentProject: projectWith("app_1"), hasToolCalls: true });
    tracker.recordSetback();
    tracker.recordSetback();
    tracker.recordRun({ at: 600, workspace: stage1, parentProject: projectWith("app_1"), hasToolCalls: true });
    assert.equal(tracker.readApproachLedger(600)?.projectSinceLastMilestone, undefined, "single approach stays compact");

    // Approach 2 (rename without milestone completion): 500ms + 1 setback on s2 -> 3 project setbacks
    tracker.recordRun({ at: 600, workspace: stage2, parentProject: projectWith("app_2"), hasToolCalls: true });
    tracker.recordSetback();
    tracker.recordRun({ at: 1_100, workspace: stage2, parentProject: projectWith("app_2"), hasToolCalls: true });

    // Approach 3 (2nd rename without milestone completion): 3 unreviewed setbacks trigger immediately even on fresh stage3.
    tracker.recordRun({ at: 1_100, workspace: stage3, parentProject: projectWith("app_3"), hasToolCalls: true });
    tracker.recordRun({ at: 1_200, workspace: stage3, parentProject: projectWith("app_3"), hasToolCalls: true });

    const ledger = tracker.readApproachLedger(1_200);
    assert.deepEqual(ledger?.projectSinceLastMilestone, {
      onlineMs: 1_200,
      approachSwitches: 2,
      setbacks: 3,
      stagesInterruptedBySetback: 2,
      closedStages: 0,
      reworkOnlineMs: 100,
    });
    const review = tracker.peekMacroRetrospective(1_200);
    assert.ok(review, "approach renames must not evade retrospective triggers");
    assert.ok(review.triggerReasons.includes("milestone_stalled"));
    assert.ok(review.triggerReasons.includes("repeated_setbacks"));

    // Persists and reloads cleanly through exploration ledger file.
    const parsed = parseExplorationLedgerFile(tracker.exportExplorationLedger(1_200));
    const resumed = createGoalProgressTracker({
      sessionKey: "project-continuity-resumed",
      initialApproachLedger: parsed?.initialApproachLedger,
    });
    assert.deepEqual(resumed.readApproachLedger()?.projectSinceLastMilestone, {
      onlineMs: 1_200,
      approachSwitches: 2,
      setbacks: 3,
      stagesInterruptedBySetback: 2,
      closedStages: 0,
      reworkOnlineMs: 100,
    });

    // Completing a milestone resets project-wide continuity counters.
    tracker.recordRun({ at: 1_300, workspace: stage3, parentProject: projectWith("app_3", true), hasToolCalls: true });
    assert.equal(tracker.readApproachLedger(1_300)?.projectSinceLastMilestone, undefined);
  });

  it("enforces project-wide cooldown on projectSwitchGate after a retrospective or reaffirmation and avoids false rework ratios on brand-new approaches", () => {
    const projectWith = (
      approachId: string,
      reaffirmedAt?: number
    ): WorkingContext => ({
      ...project,
      approach: {
        id: approachId,
        summary: `Approach ${approachId}`,
        targetMilestoneId: "m1",
        declaredAt: 0,
        ...(reaffirmedAt !== undefined ? { reaffirmedAt } : {}),
      },
      milestones: [
        { id: "m1", title: "Milestone 1", status: "active", updatedAt: 0 },
        { id: "m2", title: "Milestone 2", status: "pending", updatedAt: 0 },
      ],
    });
    const stage1 = child("s1", "exploration");
    const stage2 = child("s2", "exploration");
    const stage3 = child("s3", "gathering");

    const cases = [
      {
        label: "consumed retrospective followed by immediate approach switch + short gathering stage",
        action: "consume" as const,
        legacyBeforeSwitch: false,
        expectImmediateReview: false,
        expectReviewAfterCooldown: ["milestone_stalled"],
      },
      {
        label: "reaffirmed approach followed by immediate approach switch + short gathering stage",
        action: "reaffirm" as const,
        legacyBeforeSwitch: false,
        expectImmediateReview: false,
        expectReviewAfterCooldown: ["milestone_stalled"],
      },
      {
        label: "legacy checkpoint with lastRetrospectiveAtOnlineMs only still enforces project cooldown across approach switch",
        action: "consume" as const,
        legacyBeforeSwitch: true,
        expectImmediateReview: false,
        expectReviewAfterCooldown: ["milestone_stalled"],
      },
      {
        label: "restored (skipped) retrospective does not suppress projectSwitchGate after approach switch",
        action: "consume_and_restore" as const,
        legacyBeforeSwitch: false,
        expectImmediateReview: true,
        expectReviewAfterCooldown: ["repeated_setbacks", "milestone_stalled"],
      },
    ];

    for (const row of cases) {
      let tracker = createGoalProgressTracker({
        sessionKey: `switch-cooldown-${row.label}`,
        macroRetrospectiveMinOnlineMs: 1_000,
        macroRetrospectiveCooldownOnlineMs: 1_000,
      });
      // Build 1 switch + 1,200ms online + 3 setbacks so app_2 triggers a duration retrospective at t=1,200.
      tracker.recordRun({ at: 0, workspace: stage1, parentProject: projectWith("app_1"), hasToolCalls: true });
      tracker.recordSetback();
      tracker.recordSetback();
      tracker.recordRun({ at: 200, workspace: stage1, parentProject: projectWith("app_1"), hasToolCalls: true });
      tracker.recordRun({ at: 200, workspace: stage2, parentProject: projectWith("app_2"), hasToolCalls: true });
      tracker.recordSetback();
      tracker.recordRun({ at: 1_200, workspace: stage2, parentProject: projectWith("app_2"), hasToolCalls: true });
      assert.ok(tracker.peekMacroRetrospective(1_200), `${row.label}: baseline retrospective ready on app_2`);

      if (row.action === "consume") {
        assert.ok(tracker.consumeMacroRetrospective(1_200));
      } else if (row.action === "reaffirm") {
        tracker.recordRun({ at: 1_200, workspace: stage2, parentProject: projectWith("app_2", 1_200), hasToolCalls: false });
      } else {
        const receipt = tracker.consumeMacroRetrospective(1_200)!;
        receipt.restore();
      }

      if (row.legacyBeforeSwitch) {
        const exported = tracker.exportExplorationLedger(1_200);
        const legacyLedger = exported.approachLedger
          ? (() => {
              const { lastRetrospectiveAtProjectOnlineMs: _omitted, ...rest } =
                exported.approachLedger as typeof exported.approachLedger & {
                  lastRetrospectiveAtProjectOnlineMs?: number;
                };
              return rest;
            })()
          : undefined;
        tracker = createGoalProgressTracker({
          sessionKey: `switch-cooldown-legacy-${row.label}`,
          macroRetrospectiveMinOnlineMs: 1_000,
          macroRetrospectiveCooldownOnlineMs: 1_000,
          initialApproachLedger: legacyLedger,
        });
      }

      // Immediately switch app_2 -> app_3 (approachSwitches becomes 2) and spend 100ms in a new gathering stage.
      tracker.recordRun({ at: 1_200, workspace: stage3, parentProject: projectWith("app_3"), hasToolCalls: true });
      tracker.recordRun({ at: 1_300, workspace: stage3, parentProject: projectWith("app_3"), hasToolCalls: true });

      const immediate = tracker.peekMacroRetrospective(1_300);
      if (row.expectImmediateReview) {
        assert.ok(immediate, `${row.label}: restored retrospective must still trigger`);
        assert.deepEqual(immediate.triggerReasons, row.expectReviewAfterCooldown, row.label);
        continue;
      }
      assert.equal(immediate, undefined, `${row.label}: must not re-fire 100ms after retrospective`);

      // Verify persistence across restart preserves the project-level cooldown baseline.
      const parsed = parseExplorationLedgerFile(tracker.exportExplorationLedger(1_300));
      const resumed = createGoalProgressTracker({
        sessionKey: `switch-cooldown-resumed-${row.label}`,
        macroRetrospectiveMinOnlineMs: 1_000,
        macroRetrospectiveCooldownOnlineMs: 1_000,
        initialApproachLedger: parsed?.initialApproachLedger,
      });
      resumed.recordRun({ at: 1_300, workspace: stage3, parentProject: projectWith("app_3"), hasToolCalls: true });
      resumed.recordRun({ at: 2_199, workspace: stage3, parentProject: projectWith("app_3"), hasToolCalls: true });
      assert.equal(resumed.peekMacroRetrospective(2_199), undefined, `${row.label}: still inside cooldown at +999ms`);

      // Once project online time reaches +1,000ms past the last retrospective (total 2,200ms) and the new stage
      // passes commitment grace (or closes), projectSwitchGate fires milestone_stalled without false high_rework_ratio
      // or stale historical repeated_setbacks.
      const stage4 = child("s4", "gathering");
      resumed.recordRun({ at: 2_199, workspace: stage4, parentProject: projectWith("app_4"), hasToolCalls: true });
      resumed.recordRun({ at: 2_250, workspace: stage4, parentProject: projectWith("app_4"), hasToolCalls: true });
      assert.equal(resumed.peekMacroRetrospective(2_250), undefined, `${row.label}: fresh stage4 shielded during commitment grace`);
      resumed.recordRun({ at: 2_600, workspace: stage4, parentProject: projectWith("app_4"), hasToolCalls: true });
      const afterCooldown = resumed.peekMacroRetrospective(2_600);
      assert.ok(afterCooldown, `${row.label}: projectSwitchGate must fire once cooldown and commitment grace elapse`);
      assert.deepEqual(afterCooldown.triggerReasons, row.expectReviewAfterCooldown, row.label);
    }
  });

  it("triggers only cognitive built-in reasons while exposing expenditure metrics to checkpoint hooks after three closed stages", () => {
    for (const [label, expectedStages, reworkMs, movementMs, commuteM, setbacks, available, reason] of [
      ["stage overrun", 2, 0, 0, 0, 0, undefined, "expected_stages_exceeded"],
      ["within estimate", 3, 0, 0, 0, 0, undefined, undefined],
      ["45 percent rework stays factual in ledger without built-in trigger", undefined, 45, 0, 0, 0, undefined, undefined],
      ["44 percent rework", undefined, 44, 0, 0, 0, undefined, undefined],
      ["half the time and one kilometer stays factual in ledger without built-in trigger", undefined, 0, 50, 1_000, 0, undefined, undefined],
      ["too little movement time", undefined, 0, 49, 1_000, 0, undefined, undefined],
      ["too little known commute", undefined, 0, 50, 999, 0, undefined, undefined],
      ["two setbacks", undefined, 0, 0, 0, 2, undefined, "repeated_setbacks"],
      ["one setback", undefined, 0, 0, 0, 1, undefined, undefined],
      ["one stage of stock stays factual in ledger without built-in trigger", undefined, 0, 0, 0, 0, 2, undefined],
      ["one and a half stages of stock", undefined, 0, 0, 0, 0, 3, undefined],
    ] as const) {
      const checkpoints: Array<{ stageCountGate: boolean; durationGate: boolean; totalOnlineMs: number }> = [];
      const tracker = createGoalProgressTracker({
        sessionKey: label,
        onMacroRetrospectiveCheckpoint: (ctx) => {
          checkpoints.push({
            stageCountGate: ctx.stageCountGate,
            durationGate: ctx.durationGate,
            totalOnlineMs: ctx.approachLedger.totalOnlineMs,
          });
        },
      });
      const parentProject = { ...project, approach: { id: "a", summary: "Plan", declaredAt: 0, expectedStages } };
      const common = { parentProject, currentSpace: "known" };
      const stock = (quantity: number) => available === undefined ? undefined : { carriedCounts: new Map([["supply", quantity]]) };
      tracker.observeWorld({ workspace: null, at: 0, currentSpace: "known", currentPosition: [commuteM, 0, 0] });
      const first = child("first", reworkMs ? "gathering" : "exploration");
      const second = child("second", "general");
      const third = child("third", "general");
      tracker.observeWorld({ ...common, workspace: first, at: 0, currentPosition: [0, 0, 0], worldLedger: stock((available ?? 0) + 6) });
      for (let i = 0; i < setbacks; i++) tracker.recordSetback();
      if (movementMs) tracker.recordExecution({ actions: ["navigate"], status: "completed", startedAt: 0, endedAt: movementMs });
      const firstEnd = reworkMs || 60;
      tracker.observeWorld({ ...common, workspace: first, at: firstEnd, currentPosition: [commuteM, 0, 0], worldLedger: stock(available ?? 0) });
      tracker.observeWorld({ ...common, workspace: second, previousWorkspace: { ...first, lifecycle: "closed" },
        at: firstEnd, worldLedger: stock(available ?? 0) });
      tracker.observeWorld({ ...common, workspace: third, previousWorkspace: { ...second, lifecycle: "closed" },
        at: 80, worldLedger: stock(available ?? 0) });
      assert.equal(tracker.peekMacroRetrospective(), undefined, label);
      assert.equal(checkpoints.length, 0, `${label}: no checkpoint before stage gate`);
      tracker.observeWorld({ ...common, workspace: { ...third, lifecycle: "closed" }, at: 100, worldLedger: stock(available ?? 0) });
      const fact = tracker.readApproachLedger()!;
      assert.deepEqual([fact.totalOnlineMs, fact.reworkAndUpkeepOnlineMs, fact.totalMovementOnlineMs, fact.totalKnownCommuteM],
        [100, reworkMs, movementMs, commuteM], label);
      assert.equal(checkpoints.length, 1, `${label}: checkpoint emitted at 3-stage boundary`);
      assert.equal(checkpoints[0]?.stageCountGate, true, label);
      assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, reason && [reason], label);
    }
  });

  it("keeps cumulative movement and commute when a long stage outgrows its local route history", () => {
    const spaces = Array.from({ length: 8 }, (_, n) => `room-${n}`);
    const tracker = createGoalProgressTracker({ sessionKey: "long-commute", initialVisitedSectors: {
      corridor: Array.from({ length: 4_098 }, (_, n) => `${n},0`),
      ...Object.fromEntries(spaces.map(space => [space, ["0,0", "1,0"]])),
    } });
    const observe = (stage: WorkingContext, at: number, currentSpace: string, x: number) =>
      tracker.observeWorld({ workspace: stage, parentProject: project, at, currentSpace, currentPosition: [x, 0, 0] });
    const survey = child("survey", "exploration");
    for (let n = 0; n <= 4_097; n++) observe(survey, n, "corridor", 16 * n);
    for (const [i, space] of spaces.entries()) {
      observe(survey, 4_100 + 2 * i, space, 0);
      observe(survey, 4_101 + 2 * i, space, 16);
    }
    tracker.recordExecution({ actions: ["navigate"], status: "completed", startedAt: 0, endedAt: 10 });
    tracker.observeWorld({ workspace: { ...survey, lifecycle: "closed" }, at: 4_120, parentProject: project });
    for (const [kind, start, space, distance, expectedCommute, expectedMovement] of [
      ["production", 4_130, "corridor", 32, 65_712, 18],
      ["gathering", 4_150, "room-0", 16, 65_728, 26],
    ] as const) {
      const stage = child(kind, kind);
      observe(stage, start, space, 0);
      observe(stage, start + 8, space, distance);
      tracker.recordExecution({ actions: ["navigate"], status: "completed", startedAt: start, endedAt: start + 8 });
      tracker.observeWorld({ workspace: { ...stage, lifecycle: "closed" }, parentProject: project, at: start + 10 });
      const fact = tracker.readApproachLedger();
      assert.deepEqual([fact?.totalKnownCommuteM, fact?.totalMovementOnlineMs], [expectedCommute, expectedMovement], kind);
    }
  });

  it("merges affect into one pending review and rolls a skipped review back to its prior stage count", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "cooldown" });
    assert.equal(tracker.noteAffectMilestoneStalled(), false);
    assert.equal(tracker.consumeMacroRetrospective(), undefined);
    tracker.observeWorld({ workspace: project, at: 0 });
    assert.equal(tracker.noteAffectMilestoneStalled(), true);
    assert.deepEqual(tracker.consumeMacroRetrospective()?.triggerReasons, ["milestone_stalled"]);
    assert.equal(tracker.noteAffectMilestoneStalled(), true);
    assert.equal(tracker.peekMacroRetrospective(), undefined, "the consumed review already covers affect in this turn");
    tracker.recordRun({ workspace: project, at: 1, hasToolCalls: false });
    assert.equal(tracker.noteAffectMilestoneStalled(), true);
    assert.equal(tracker.peekMacroRetrospective(), undefined, "affect for the just-finished review is also covered");
    tracker.recordSetback();
    tracker.recordSetback();
    for (const at of [10, 20, 30]) finishChild(tracker, project, at, "gathering");
    tracker.noteAffectMilestoneStalled();
    tracker.noteAffectMilestoneStalled();
    const before = tracker.peekMacroRetrospective()!;
    const checkpoint = tracker.exportExplorationLedger(40).approachLedger;
    assert.deepEqual(before.triggerReasons, ["repeated_setbacks", "milestone_stalled"]);
    tracker.consumeVisitedDirty({ force: true });
    const consumed = tracker.consumeMacroRetrospective()!;
    assert.deepEqual(consumed.approachLedger, before.approachLedger);
    assert.equal(tracker.consumeVisitedDirty({ force: true }), true, "consumption needs a durable checkpoint");
    assert.equal(tracker.readApproachLedger()?.stagesSinceLastRetrospective, 0);
    assert.equal(tracker.peekMacroRetrospective(), undefined);
    assert.equal(tracker.exportExplorationLedger(40).approachLedger?.pendingMacroRetrospective, false);
    consumed.restore();
    assert.deepEqual(tracker.peekMacroRetrospective(), before);
    assert.deepEqual(tracker.exportExplorationLedger(40).approachLedger, checkpoint);
    assert.equal(tracker.consumeVisitedDirty({ force: true }), true, "rollback also needs a durable checkpoint");
    tracker.consumeMacroRetrospective();
    consumed.restore();
    assert.equal(tracker.peekMacroRetrospective(), undefined, "an already restored receipt cannot resurrect another consumption");
    tracker.recordSetback();
    tracker.recordSetback();
    for (const [at, since, pending] of [[40, 1, false], [50, 2, false], [60, 3, true]] as const) {
      finishChild(tracker, project, at);
      assert.equal(tracker.readApproachLedger()?.stagesSinceLastRetrospective, since);
      assert.equal(!!tracker.peekMacroRetrospective(), pending);
    }
    const second = tracker.consumeMacroRetrospective()!;
    second.restore();
    assert.equal(tracker.readApproachLedger()?.stagesSinceLastRetrospective, 3, "restore the previous nonzero cooldown baseline");
  });

  it("reaffirms the same approach without losing expenditure and grants the additional expected-stage window", () => {
    for (const [expectedStages, firstOverrun, nextOverrun] of [[1, 3, 6], [3, 4, 8]] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: "reaffirm" });
      const approach = { id: "a", summary: "Plan", expectedStages, declaredAt: 0 };
      let parentProject: WorkingContext = { ...project, approach };
      for (let n = 1; n <= firstOverrun; n++) finishChild(tracker, parentProject, n * 10);
      assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["expected_stages_exceeded"]);
      const before = tracker.readApproachLedger();
      parentProject = { ...project, approach: { ...approach, reaffirmedAt: firstOverrun * 10 + 10 } };
      tracker.recordRun({ workspace: parentProject, at: firstOverrun * 10 + 10, hasToolCalls: false });
      // Reaffirming adds cross-stage evidence without changing the observed expenditure.
      assert.deepEqual(tracker.readApproachLedger(), { ...before, reaffirmsWithoutMilestone: 1 });
      assert.equal(tracker.peekMacroRetrospective(), undefined);
      for (let n = firstOverrun + 1; n <= nextOverrun; n++) {
        finishChild(tracker, parentProject, n * 10);
        assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons,
          n === nextOverrun ? ["expected_stages_exceeded"] : undefined, `estimate ${expectedStages}, stage ${n}`);
      }
      tracker.noteAffectMilestoneStalled();
      tracker.observeWorld({ workspace: { ...project, approach: { ...approach, reaffirmedAt: 200 } }, at: 200 });
      assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["milestone_stalled"]);
    }
  });

  it("starts a fresh scope on project, approach or milestone changes, including equal done counts", () => {
    const m1 = project.milestones![0];
    const done = { ...m1, id: "done", status: "done" as const };
    const app = { id: "a", summary: "Plan", targetMilestoneId: m1.id, expectedStages: 1, declaredAt: 0 };
    const explicit = { ...project, approach: app, milestones: [m1, done] };
    for (const [label, before, after, expected] of [
      ["new done milestone", explicit, { ...explicit, milestones: [done, { ...m1, status: "done" }] }, "project:m1:a"],
      ["new done id with equal count", explicit, { ...explicit, milestones: [m1, { ...done, id: "also-done" }] }, "project:m1:a"],
      ["declared approach", project, explicit, "project:m1:a"],
      ["replaced approach", explicit, { ...explicit, approach: { ...app, id: "b" } }, "project:m1:b"],
      ["removed approach", explicit, project, "project:m1:__implicit__"],
      ["different active target", project, { ...project, milestones: [{ ...m1, id: "next" }] }, "project:next:__implicit__"],
      ["no active milestone", project, { ...project, milestones: [] }, "project:__project__:__implicit__"],
      ["closed project", explicit, { ...explicit, lifecycle: "closed" }, undefined],
      ["different project", explicit, { ...project, workspaceId: "other" }, "other:m1:__implicit__"],
    ] as const satisfies ReadonlyArray<readonly [string, WorkingContext, WorkingContext, string | undefined]>) {
      const tracker = createGoalProgressTracker({ sessionKey: label });
      finishChild(tracker, before, 0, "gathering");
      tracker.recordSetback();
      tracker.noteAffectMilestoneStalled();
      const consumed = tracker.consumeMacroRetrospective()!;
      finishChild(tracker, before, 10);
      finishChild(tracker, before, 20);
      tracker.noteAffectMilestoneStalled();
      const partial = child("unfinished", "exploration");
      tracker.observeWorld({ workspace: partial, parentProject: before, at: 31, worldLedger: { carriedCounts: new Map([["x", 3]]) } });
      tracker.observeWorld({ workspace: partial, parentProject: before, at: 32, worldLedger: { carriedCounts: new Map() } });
      tracker.observeWorld({ workspace: after, previousWorkspace: { ...partial, lifecycle: "closed" }, at: 40 });
      consumed.restore();
      assert.equal(tracker.peekMacroRetrospective(), undefined, label);
      assert.equal(tracker.exportExplorationLedger(40).approachLedger?.scopeKey, expected, label);
      const fact = tracker.readApproachLedger();
      if (!expected) {
        assert.equal(fact, undefined, label);
        assert.equal(tracker.noteAffectMilestoneStalled(), false, label);
      } else {
        assert.deepEqual([fact?.closedStagesWithoutMilestone, fact?.stagesSinceLastRetrospective, fact?.totalOnlineMs,
          fact?.setbackCount, fact?.topLosses, fact?.byGoalKind], [0, 0, 0, 0, [], {}], label);
      }
    }
  });

  it("counts a terminal child observation once, even without a prior visit, and keeps foreign or stale closures out", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "terminal-evidence" });
    const target = { ...project, milestones: [...project.milestones!, {
      id: "declared", status: "pending" as const, title: "Declared target", updatedAt: 0,
    }], approach: { id: "a", summary: "Plan", declaredAt: 0, targetMilestoneId: "declared" } };
    tracker.observeWorld({ workspace: target, at: 0 });
    const terminal = { ...child("closed", "construction"), lifecycle: "closed" as const, updatedAt: 5,
      detour: { reason: "inspect", startedAt: 2 } };
    for (const [label, at, closed, expected] of [
      ["another parent's child", 4, { ...terminal, parentWorkspaceId: "other" }, 0],
      ["terminal child", 5, terminal, 1],
      ["replayed terminal child", 6, terminal, 1],
    ] as const) {
      tracker.recordRun({ workspace: null, parentProject: target, previousWorkspace: closed, at, hasToolCalls: false });
      assert.equal(tracker.readApproachLedger()?.closedStagesWithoutMilestone, expected, label);
    }
    assert.deepEqual(tracker.readApproachLedger()?.byGoalKind, { construction: { stages: 1, onlineMs: 0 } });
    assert.equal(tracker.readApproachLedger()?.detourCount, 1);
    assert.equal(tracker.readApproachLedger()?.targetMilestoneId, "declared");
    const next = { ...target, approach: { ...target.approach, id: "b", declaredAt: 10 } };
    tracker.observeWorld({ workspace: next, previousWorkspace: terminal, at: 10 });
    tracker.recordRun({ workspace: null, parentProject: next, previousWorkspace: terminal, at: 12, hasToolCalls: false });
    assert.equal(tracker.readApproachLedger()?.closedStagesWithoutMilestone, 0, "late closure from the previous scope");
    tracker.observeWorld({ workspace: null, previousWorkspace: { ...next, lifecycle: "closed" }, at: 15 });
    assert.equal(tracker.readApproachLedger(), undefined);
  });

  it("keeps an observed child linked across a missing project sample and starts its new approach at the change", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "in-progress-reset" });
    const stage = { ...child("ongoing", "general"), parentWorkspaceId: undefined };
    const sample = (at: number, count: number, parentProject?: WorkingContext) =>
      tracker.observeWorld({ workspace: stage, at, parentProject, worldLedger: { carriedCounts: new Map([["supply", count]]) } });
    sample(0, 20, project);
    sample(10, 18);
    assert.equal(tracker.readApproachLedger(15)?.totalOnlineMs, 15);
    const replacement = { ...project, approach: { id: "a", declaredAt: 20, summary: "Plan" } };
    sample(20, 10, replacement);
    assert.deepEqual(tracker.readApproachLedger()?.topLosses, [], "a delta spanning the scope boundary has no attribution");
    tracker.recordExecution({ actions: ["travel_to"], status: "completed", startedAt: 15, endedAt: 25 });
    sample(30, 9);
    const current = tracker.readApproachLedger()!;
    assert.deepEqual([current.totalOnlineMs, current.totalMovementOnlineMs, current.topLosses],
      [10, 5, [{ resource: "supply", kind: "count", totalConsumed: 1, meanPerStage: 1, verifiedStageRunway: 9 }]]);
    tracker.observeWorld({ workspace: { ...stage, parentWorkspaceId: "different" }, at: 40 });
    assert.equal(tracker.noteAffectMilestoneStalled(), false, "a different, unread parent cannot inherit the active scope");
  });

  it("measures a newly reported detour from its start across terminal movement reports and overlapping gaps", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "detour-evidence" });
    const stage = child("s", "exploration");
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
    const movement = { actions: ["navigate"], status: "completed", startedAt: 0, endedAt: 10,
      offlineIntervals: [{ from: 2, to: 4 }] } as const;
    tracker.recordExecution(movement);
    tracker.recordExecution({ ...movement, startedAt: 6 });
    assert.equal(tracker.readApproachLedger()?.totalMovementOnlineMs, 8);
    tracker.observeWorld({ workspace: { ...stage, detour: { startedAt: 4, reason: "inspect" } }, parentProject: project, at: 12,
      pausedIntervals: [{ from: 6, to: 8 }] });
    const fact = tracker.readApproachLedger()!;
    assert.deepEqual([fact.totalOnlineMs, fact.totalMovementOnlineMs, fact.reworkAndUpkeepOnlineMs, fact.detourCount], [8, 6, 6, 1]);
  });

  it("evaluates new run evidence during a stage and remembers a reopened milestone until it completes again", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "run-evidence" });
    const done = { id: "previous", status: "done" as const, title: "Earlier milestone", updatedAt: 0 };
    const withDone = { ...project, milestones: [...project.milestones!, done] };
    for (const at of [0, 10, 20]) finishChild(tracker, withDone, at);
    tracker.observeWorld({ workspace: project, at: 31 });
    assert.equal(tracker.readApproachLedger()?.closedStagesWithoutMilestone, 3);
    tracker.recordSetback();
    tracker.recordSetback();
    assert.equal(tracker.peekMacroRetrospective(), undefined);
    tracker.recordRun({ workspace: child("new"), parentProject: project, at: 40, hasToolCalls: false });
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["repeated_setbacks"]);
    tracker.observeWorld({ workspace: withDone, at: 45 });
    assert.equal(tracker.peekMacroRetrospective(), undefined);
    assert.equal(tracker.readApproachLedger()?.closedStagesWithoutMilestone, 0);
  });

  it("round-trips a live visit and pending review while holding offline changes unknown until fresh observations", () => {
    const parentProject = { ...project, approach: { id: "a", summary: "Plan", expectedStages: 1, declaredAt: 0 } };
    const tracker = createGoalProgressTracker({ sessionKey: "resume" });
    for (const at of [0, 10, 20]) finishChild(tracker, parentProject, at);
    tracker.consumeMacroRetrospective();
    const reaffirmed = { ...parentProject, approach: { ...parentProject.approach, reaffirmedAt: 30 } };
    const stage = { ...child("ongoing", "exploration"), detour: { reason: "inspect", startedAt: 30 } };
    const observe = (at: number, count: number) => tracker.observeWorld({ workspace: stage, parentProject: reaffirmed, at,
      worldLedger: { carriedCounts: new Map([["supply", count]]) } });
    observe(30, 15);
    observe(40, 10);
    tracker.recordExecution({ actions: ["navigate"], startedAt: 32, endedAt: 36, status: "completed" });
    tracker.recordSetback();
    tracker.recordRun({ workspace: stage, parentProject: reaffirmed, at: 40, hasToolCalls: true });
    tracker.recordRun({ workspace: stage, parentProject: reaffirmed, at: 40, hasToolCalls: false });
    tracker.noteAffectMilestoneStalled();
    const file = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(40)));
    const saved = tracker.readApproachLedger();
    assert.ok(file.approachLedger);
    for (const [label, options] of [
      ["direct initial state", { initialApproachLedger: file.approachLedger }],
      ["parsed ledger file", parseExplorationLedgerFile(file)],
    ] as const) {
      const restored = createGoalProgressTracker({ sessionKey: label, ...options });
      assert.deepEqual(restored.readApproachLedger(90), saved, label);
      assert.deepEqual(restored.peekMacroRetrospective()?.triggerReasons, ["milestone_stalled"], label);
      assert.equal(restored.exportExplorationLedger(90).approachLedger?.reaffirmedAtStageCount, 3, label);
      restored.observeWorld({ workspace: stage, parentProject: reaffirmed, at: 100, worldLedger: { carriedCounts: new Map([["supply", 2]]) } });
      restored.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" }, parentProject: reaffirmed, at: 110,
        hasToolCalls: true, worldLedger: { carriedCounts: new Map([["supply", 1]]) } });
      const fact = restored.readApproachLedger()!;
      assert.deepEqual([fact.closedStagesWithoutMilestone, fact.stagesSinceLastRetrospective, fact.detourCount,
        fact.totalOnlineMs, fact.reworkAndUpkeepOnlineMs, fact.totalMovementOnlineMs, fact.topLosses], [
        4, 1, 1, 50, 20, 4, [{ resource: "supply", kind: "count", totalConsumed: 6, meanPerStage: 1.5, verifiedStageRunway: 0.7 }],
      ], label);
      assert.deepEqual(restored.peekMacroRetrospective()?.triggerReasons, ["milestone_stalled"], label);
    }
    const legacy = { formatVersion: 1, updatedAt: 40, spaces: { site: ["1,2"] } };
    for (const [label, raw] of [
      ["legacy format", legacy], ["malformed ledger", { ...legacy, approachLedger: { scopeKey: 5 } }],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label, ...parseExplorationLedgerFile(raw) });
      assert.deepEqual(tracker.exportVisitedSectors(), { site: ["1,2"] }, label);
      assert.equal(tracker.readApproachLedger(), undefined, label);
    }
  });

  it("rejects malformed approach checkpoints independently of previously persisted visited sectors", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "checkpoint-boundary" });
    finishChild(tracker, project, 0, "gathering");
    const saved = tracker.exportExplorationLedger(10).approachLedger!;
    const stage = saved.stages[0];
    for (const [label, invalid] of [
      ["scope does not match identities", { ...saved, scopeKey: "other" }],
      ["invalid project id", { ...saved, projectWorkspaceId: 1 }],
      ["invalid milestone", { ...saved, targetMilestoneId: "" }],
      ["invalid approach", { ...saved, approachId: 5 }],
      ["zero expectation", { ...saved, expectedStages: 0 }],
      ["invalid timestamp", { ...saved, lastReaffirmedAt: NaN }],
      ["invalid reset timestamp", { ...saved, resetAt: -1 }],
      ["fractional setbacks", { ...saved, setbackCount: 1.5 }],
      ["missing baseline milestone ids", { ...saved, doneMilestoneIds: null }],
      ["unknown review reason", { ...saved, pendingMacroRetrospective: true, pendingMacroRetrospectiveReasons: ["unknown"] }],
      ["pending with no reasons", { ...saved, pendingMacroRetrospective: true }],
      ["bad cooldown", { ...saved, lastRetrospectiveAtStageCount: 2 }],
      ["negative retrospective online baseline", { ...saved, lastRetrospectiveAtOnlineMs: -1 }],
      ["bad reaffirmation baseline", { ...saved, reaffirmedAtStageCount: 1 }],
      ["missing stages", { ...saved, stages: undefined }],
      ["duplicate stage", { ...saved, stages: [stage, stage] }],
      ["unknown kind", { ...saved, stages: [{ ...stage, goalKind: "other" }] }],
      ["detour exceeds observed time", { ...saved, stages: [{ ...stage, detourOnlineMs: 11 }] }],
      ["movement exceeds observed time", { ...saved, stages: [{ ...stage, movementOnlineMs: 11 }] }],
      ["unmeasured distance", { ...saved, stages: [{ ...stage, knownCommuteM: Infinity }] }],
      ["repeated detour id", { ...saved, stages: [{ ...stage, detourStarts: [0, 0] }] }],
      ["unknown loss unit", { ...saved, losses: [{ resource: "x", consumed: 1, kind: "other" }] }],
      ["negative loss", { ...saved, losses: [{ resource: "x", consumed: -2, kind: "count" }] }],
    ] as const) {
      assert.deepEqual(parseExplorationLedgerFile({ approachLedger: invalid, spaces: { area: ["1,2"] } }),
        { initialVisitedSectors: { area: ["1,2"] } }, label);
    }
    assert.equal(createGoalProgressTracker({ sessionKey: "unchecked input", initialApproachLedger: { ...saved, setbackCount: -1 } })
      .readApproachLedger(), undefined);
  });

  it("counts distinct approach reaffirmations, resets them with the scope, and persists the count", () => {
    const approach: NonNullable<WorkingContext["approach"]> = { id: "a", summary: "Plan", declaredAt: 0 };
    const reaffirmed = (reaffirmedAt?: number, overrides: Partial<WorkingContext> = {}): WorkingContext => ({
      ...project, ...overrides, approach: { ...approach, ...(reaffirmedAt !== undefined && { reaffirmedAt }) },
    });
    const tracker = createGoalProgressTracker({ sessionKey: "reaffirm-count" });
    finishChild(tracker, reaffirmed(), 0);
    assert.equal(tracker.readApproachLedger()?.reaffirmsWithoutMilestone, undefined, "starts omitted");
    tracker.recordRun({ workspace: reaffirmed(10), at: 10, hasToolCalls: false });
    assert.equal(tracker.readApproachLedger()?.reaffirmsWithoutMilestone, 1);
    tracker.recordRun({ workspace: reaffirmed(20), at: 20, hasToolCalls: false });
    assert.equal(tracker.readApproachLedger()?.reaffirmsWithoutMilestone, 2);
    tracker.recordRun({ workspace: reaffirmed(20), at: 21, hasToolCalls: false });
    assert.equal(tracker.readApproachLedger()?.reaffirmsWithoutMilestone, 2, "a replayed timestamp is not a new reaffirmation");
    tracker.recordRun({ workspace: reaffirmed(15), at: 22, hasToolCalls: false });
    assert.equal(tracker.readApproachLedger()?.reaffirmsWithoutMilestone, 2, "an older timestamp is not a new reaffirmation");
    const file = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(22)));
    const restored = createGoalProgressTracker({ sessionKey: "reaffirm-count-restored", ...parseExplorationLedgerFile(file) });
    assert.equal(restored.readApproachLedger()?.reaffirmsWithoutMilestone, 2);
    assert.equal(restored.exportExplorationLedger(22).approachLedger?.reaffirmsWithoutMilestone, 2);
    for (const [label, changed] of [
      ["milestone completion", reaffirmed(20, { milestones: [{ ...project.milestones![0], status: "done" as const }] })],
      ["approach change", { ...project, approach: { ...approach, id: "b", reaffirmedAt: 20 } }],
    ] satisfies ReadonlyArray<readonly [string, WorkingContext]>) {
      const scoped = createGoalProgressTracker({ sessionKey: label });
      finishChild(scoped, reaffirmed(), 0);
      scoped.recordRun({ workspace: reaffirmed(10), at: 10, hasToolCalls: false });
      scoped.recordRun({ workspace: reaffirmed(20), at: 20, hasToolCalls: false });
      assert.equal(scoped.readApproachLedger()?.reaffirmsWithoutMilestone, 2, label);
      scoped.observeWorld({ workspace: changed, at: 30 });
      assert.equal(scoped.readApproachLedger()?.reaffirmsWithoutMilestone, undefined, label);
    }
  });

  it("loads legacy approach checkpoints and rejects invalid cross-stage evidence", () => {
    const approach = { id: "a", summary: "Plan", declaredAt: 0 };
    const tracker = createGoalProgressTracker({ sessionKey: "approach-evidence-parse" });
    finishChild(tracker, { ...project, approach }, 0);
    tracker.recordRun({ workspace: { ...project, approach: { ...approach, reaffirmedAt: 10 } }, at: 10, hasToolCalls: false });
    const saved = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(10).approachLedger));
    assert.equal(saved.reaffirmsWithoutMilestone, 1);
    assert.equal(saved.stages[0].goal, "Complete stage 1");
    const legacy = JSON.parse(JSON.stringify(saved));
    delete legacy.reaffirmsWithoutMilestone;
    delete legacy.stages[0].goal;
    const legacyOptions = parseExplorationLedgerFile({ formatVersion: 1, updatedAt: 10, spaces: {}, approachLedger: legacy });
    assert.ok(legacyOptions?.initialApproachLedger);
    const inferred = createGoalProgressTracker({ sessionKey: "approach-evidence-legacy", ...legacyOptions });
    assert.equal(inferred.readApproachLedger()?.reaffirmsWithoutMilestone, 1, "one prior reaffirmation is provable");
    assert.deepEqual(inferred.readApproachLedger()?.recentStages, [
      { workspaceId: "stage-0", goalKind: "general", onlineMs: 10, closed: true },
    ]);
    const noBaseline = JSON.parse(JSON.stringify(legacy));
    delete noBaseline.lastReaffirmedAt;
    delete noBaseline.reaffirmedAtStageCount;
    const noBaselineOptions = parseExplorationLedgerFile({ formatVersion: 1, updatedAt: 10, spaces: {}, approachLedger: noBaseline });
    assert.ok(noBaselineOptions?.initialApproachLedger);
    assert.equal(createGoalProgressTracker({ sessionKey: "approach-evidence-no-baseline", ...noBaselineOptions })
      .readApproachLedger()?.reaffirmsWithoutMilestone, undefined);
    const stage = saved.stages[0];
    for (const [label, invalid] of [
      ["negative reaffirmations", { ...saved, reaffirmsWithoutMilestone: -1 }],
      ["fractional reaffirmations", { ...saved, reaffirmsWithoutMilestone: 1.5 }],
      ["empty stage goal", { ...saved, stages: [{ ...stage, goal: "  " }] }],
      ["overlong stage goal", { ...saved, stages: [{ ...stage, goal: "g".repeat(121) }] }],
    ] as const) {
      assert.deepEqual(parseExplorationLedgerFile({ approachLedger: invalid, spaces: { area: ["1,2"] } }),
        { initialVisitedSectors: { area: ["1,2"] } }, label);
    }
  });

  it("reports bounded recent stage evidence with live timing, labels, and persistence", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "recent-stage-evidence" });
    const kinds = ["exploration", "gathering", "production", "construction", "general"] as const;
    const goals = ["Sweep the ridge", "Gather supplies", "Craft tools", "Raise the workshop", "Tidy the camp", "Scout the pass"];
    for (let i = 0; i <= 5; i++) {
      const stage = { ...child(`recent-${i}`, kinds[i % kinds.length]), goal: goals[i] };
      tracker.observeWorld({ workspace: stage, parentProject: project, at: i * 20 });
      tracker.observeWorld({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" }, parentProject: project, at: i * 20 + 10 });
    }
    const longGoal = "a".repeat(100);
    const open = { ...child("recent-open", "gathering"), goal: longGoal };
    tracker.observeWorld({ workspace: open, parentProject: project, at: 200 });
    tracker.observeWorld({ workspace: open, parentProject: project, at: 230 });
    const fact = tracker.readApproachLedger()!;
    assert.deepEqual(fact.recentStages, [
      { workspaceId: "recent-2", goalKind: "production", goal: "Craft tools", onlineMs: 10, closed: true },
      { workspaceId: "recent-3", goalKind: "construction", goal: "Raise the workshop", onlineMs: 10, closed: true },
      { workspaceId: "recent-4", goalKind: "general", goal: "Tidy the camp", onlineMs: 10, closed: true },
      { workspaceId: "recent-5", goalKind: "exploration", goal: "Scout the pass", onlineMs: 10, closed: true },
      { workspaceId: "recent-open", goalKind: "gathering", goal: `${"a".repeat(89)}…`, onlineMs: 30, closed: false },
    ]);
    const restored = createGoalProgressTracker({ sessionKey: "recent-stage-evidence-restored",
      ...parseExplorationLedgerFile(JSON.parse(JSON.stringify(tracker.exportExplorationLedger(230)))) });
    assert.deepEqual(restored.readApproachLedger()?.recentStages, fact.recentStages);
  });
});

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

it("tracks exploration and revisits across elevation bands at the same horizontal position", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "elevation" });
  const currentSpace = "cavern";
  tracker.observeWorld({ workspace: null, at: 1, currentSpace, currentPosition: [0, 51, 0] });
  tracker.observeWorld({ workspace: null, at: 2, currentSpace, currentPosition: [32, 51, 0] });
  for (const at of [3, 5]) {
    const known = workspace({ workspaceId: `known-${at}` });
    tracker.observeWorld({ workspace: known, at, currentSpace, currentPosition: [0, 51, 0] });
    tracker.observeWorld({ workspace: known, at: at + 1, currentSpace, currentPosition: [32, 51, 0] });
  }
  const survey = workspace({ workspaceId: "survey" });
  tracker.observeWorld({ workspace: survey, at: 7, currentSpace, currentPosition: [32, 51, 0] });
  assert.deepEqual(tracker.runtimeFacts(7)?.spaceFrontierStagnation, {
    space: currentSpace, zeroNewSectorStages: 2, cumulativeKnownPathM: 64, totalVisitedSectors: 2,
  });

  for (const [i, [label, y, sectors, fresh, commute]] of ([
    ["new level", 67, 1, 16, 0],
    ["new subcell within the level", 68, 1, 17, 0],
    ["upper level", 75, 2, 24, 0],
    ["reentered upper subcell", 67, 2, 24, 8],
    ["reentered interpolated subcell in a new sector", 63, 3, 24, 12],
    ["negative elevation", -54, 4, 141, 12],
  ] as const).entries()) {
    const at = 8 + i;
    tracker.observeWorld({ workspace: survey, at, currentSpace, currentPosition: [32, y, 0] });
    const facts = tracker.runtimeFacts(at);
    assert.deepEqual([facts?.stageRouteFacts?.unvisitedSectors, facts?.stageRouteFacts?.unvisitedPathM,
      facts?.stageRouteFacts?.knownCommuteM, facts?.spaceFrontierStagnation], [sectors, fresh, commute, undefined], label);
  }
  assert.deepEqual(tracker.exportVisitedSectors(), { cavern: ["0,6,0", "2,6,0", "2,8,0", "2,9,0", "2,7,0", "2,-7,0"] });
});

it("samples the recent trail across online movement and records only endpoints after gaps", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "trail" });
  const stage = workspace();
  tracker.observeWorld({ workspace: null, at: 1, currentPosition: [-1, 0, 0] });
  assert.deepEqual(tracker.readVisitedPositions(), [[-1, 0, 0]], "unnamed fallback");
  tracker.observeWorld({ workspace: null, at: 2, currentSpace: " CaVeRn ", currentPosition: [0.25, 51.25, -0.25] });
  tracker.recordRun({ workspace: stage, at: 3, hasToolCalls: false, currentPosition: [3.25, 54.25, -0.25] });
  const expected = [[0, 51, -1], [1, 52, -1], [2, 53, -1], [3, 54, -1]];
  assert.deepEqual(tracker.readVisitedPositions(" CAVERN "), expected, "continuous 3D movement across a stage change");
  assert.deepEqual(tracker.readVisitedPositions(""), [], "named spaces clear the fallback");
  assert.deepEqual(tracker.readVisitedPositions("missing"), []);

  for (const [label, observation, endpoint] of [
    ["position while offline", { at: 4, currentPosition: [4, 54, -1], offlineIntervals: [{ from: 4 }] }, undefined],
    ["first online position after an offline sample", { at: 6, currentPosition: [7, 54, -1] }, [7, 54, -1]],
    ["closed offline interval", { at: 9, currentPosition: [11, 54, -1], offlineIntervals: [{ from: 7, to: 8 }] }, [11, 54, -1]],
    ["leave with no position", { at: 10, currentSpace: "other" }, undefined],
    ["return to cavern", { at: 11, currentPosition: [15, 54, -1] }, [15, 54, -1]],
    ["step beyond 32m", { at: 12, currentPosition: [48, 54, -1] }, [48, 54, -1]],
    ["endpoint of sub-threshold movement", { at: 13, currentPosition: [47.75, 54, -1] }, [47, 54, -1]],
    ["invalid position", { at: 14, currentPosition: [49, Infinity, -1] }, undefined],
  ] as const) {
    tracker.observeWorld({ workspace: stage, currentSpace: "cavern", ...observation });
    if (endpoint) expected.push([...endpoint]);
    assert.deepEqual(tracker.readVisitedPositions("cavern"), expected, label);
  }
  assert.deepEqual(tracker.readVisitedPositions(), expected, "defaults to the active space");
  assert.deepEqual(tracker.readVisitedPositions("other"), []);
  tracker.observeWorld({ workspace: stage, at: 15, currentSpace: "other", currentPosition: [0, 0, 0] });
  tracker.observeWorld({ workspace: stage, at: 16, currentPosition: [22, 0, 0] });
  assert.deepEqual(tracker.readVisitedPositions(), Array.from({ length: 23 }, (_, x) => [x, 0, 0]),
    "an integer-aligned corridor has no missing cells");
  assert.deepEqual(tracker.readVisitedPositions("cavern"), expected, "visits are isolated by space");
});

it("restores visited cells after a stage closes and a detour starts in another space", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "detour" });
  const stage = workspace();
  tracker.observeWorld({ workspace: stage, at: 1, currentSpace: "the_nether", currentPosition: [0, 64, 0] });
  tracker.observeWorld({ workspace: stage, at: 2, currentSpace: "the_nether", currentPosition: [2, 64, 0] });
  const expected = [[0, 64, 0], [1, 64, 0], [2, 64, 0]];

  for (const [at, nextWorkspace] of [
    [3, { ...stage, lifecycle: "closed" }],
    [4, workspace({ workspaceId: "project", horizon: "project" })],
    [5, workspace({ workspaceId: "detour" })],
  ] as const) {
    tracker.observeWorld({ workspace: nextWorkspace, at, currentSpace: "overworld", currentPosition: [-3, 70, 4] });
    const file = tracker.exportExplorationLedger(at);
    assert.deepEqual(Object.keys(file.activeStage?.routes ?? {}), at === 5 ? ["overworld"] : []);
    const restored = createGoalProgressTracker({ sessionKey: "detour", ...parseExplorationLedgerFile(JSON.parse(JSON.stringify(file))) });
    assert.deepEqual(restored.readVisitedPositions("the_nether"), expected, `reload at ${at}`);
    assert.deepEqual(restored.readVisitedPositions("overworld"), [[-3, 70, 4]], `reload at ${at}`);
  }
});

it("schedules a ledger write for new cells in an already visited sector outside a stage", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "standalone-trail" });
  tracker.observeWorld({ workspace: null, at: 1_000, currentSpace: "cavern", currentPosition: [0, 0, 0] });
  assert.equal(tracker.consumeVisitedDirty({ now: 1_000 }), true);
  tracker.observeWorld({ workspace: null, at: 2_000, currentSpace: "cavern", currentPosition: [1, 0, 0] });
  assert.equal(tracker.consumeVisitedDirty({ now: 2_000 }), false);
  assert.equal(tracker.consumeVisitedDirty({ now: 16_000 }), true);
  assert.deepEqual(tracker.exportExplorationLedger(16_000).visitedPositions, { cavern: [[0, 0, 0], [1, 0, 0]] });
  assert.equal(tracker.consumeVisitedDirty({ force: true }), false);
});

it("bounds hydration of a ledger containing only visited cells", () => {
  const parsed = parseExplorationLedgerFile({
    visitedPositions: {
      "": [[99, 99, 99]],
      ...Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`space-${i}`, [[0, 0, 0]]])),
      " CAVERN ": Array.from({ length: 2_049 }, (_, x) => [x, 0, 0]),
    },
  });
  const tracker = createGoalProgressTracker({ sessionKey: "visited-only", ...parsed });
  const trail = tracker.readVisitedPositions("cavern");
  assert.equal(trail.length, 2_048);
  assert.deepEqual(trail[0], [1, 0, 0]);
  assert.deepEqual(trail.at(-1), [2_048, 0, 0]);
  assert.deepEqual(tracker.readVisitedPositions(""), []);
  assert.deepEqual(tracker.readVisitedPositions("space-0"), []);
  assert.deepEqual(tracker.readVisitedPositions("space-1"), [[0, 0, 0]]);
  assert.equal(Object.keys(tracker.exportExplorationLedger(1).visitedPositions ?? {}).length, 32);
});

it("round-trips mixed elevation keys and recent trail cells and accepts older ledgers", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "mixed-ledger" });
  const stage = workspace();
  tracker.observeWorld({ workspace: stage, at: 1, currentSpace: "cavern", currentPosition: [-1, 0, 17] });
  tracker.observeWorld({ workspace: stage, at: 2, currentPosition: [-1, 8, 17] });
  tracker.observeWorld({ workspace: stage, at: 3, currentPosition: [-1, 12, 17] });
  const file = tracker.exportExplorationLedger(3);
  const active = file.activeStage!;
  const route = active.routes.cavern;
  assert.deepEqual(file.spaces, { cavern: ["-1,1", "-1,1,1"] });
  assert.deepEqual(route.exitedSubcells, ["-1,8", "-1,1,8", "-1,2,8"]);
  assert.equal(route.lastSubcell, "-1,3,8");
  const trail = Array.from({ length: 13 }, (_, y) => [-1, y, 17]);
  assert.deepEqual(route.recentVisitedPositions, trail);

  for (const [label, changes, expectedTrail, visitedPositions] of [
    ["legacy route-only trail", {}, trail],
    ["older file with no trail or last subcell", { recentVisitedPositions: undefined, lastSubcell: undefined }, []],
    ["malformed trail field", { recentVisitedPositions: "invalid" }, []],
    ["invalid entries among valid cells", {
      recentVisitedPositions: [[0, 0], [1, 2, 3, 4], [1, 2.5, 3], [0, "1", 0], [Infinity, 0, 0], [-1, 12, 17]],
    }, [[-1, 12, 17]]],
    ["malformed top-level field preserves legacy route cells", {}, trail, []],
    ["merges valid top-level cells with legacy route cells", { recentVisitedPositions: [[-1, 12, 17]] },
      [[2, -1, 0], [-1, 0, 17], [-1, 12, 17]], {
        "": [[99, 99, 99]],
        " CAVERN ": [[2.9, -0.4, 0.1], [-1, 12, 17], [0, "1", 0], [Infinity, 0, 0], [0, 0], [-1, 0, 17]],
        other: "invalid",
      }],
  ] as const) {
    const parsed = parseExplorationLedgerFile({
      ...file, visitedPositions, activeStage: { ...active, routes: { cavern: { ...route, ...changes } } },
    });
    const restored = createGoalProgressTracker({ sessionKey: "mixed-ledger", ...parsed });
    assert.deepEqual(restored.exportVisitedSectors(), file.spaces, label);
    assert.deepEqual(restored.readVisitedPositions(), expectedTrail, label);
    assert.deepEqual(restored.readVisitedPositions(""), [], label);
    const exported = restored.exportExplorationLedger(3).activeStage?.routes.cavern;
    assert.deepEqual(exported?.sectorEntries, [["-1,1", 1], ["-1,1,1", 1]], label);
    assert.deepEqual(exported?.exitedSubcells, route.exitedSubcells, label);
    assert.equal(exported?.lastSubcell, "-1,3,8", label);
    restored.observeWorld({ workspace: stage, at: 4, currentPosition: [-1, 18, 17] });
    assert.deepEqual(restored.readVisitedPositions(), [...expectedTrail, [-1, 18, 17]], label);
  }
});

it("bounds recent trail cells and spaces, refreshes revisits, and clears the trail on reset", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "bounded-trail" });
  const stage = workspace();
  for (let x = 0; x <= 2_048; x += 32) {
    tracker.observeWorld({ workspace: stage, at: x + 1, currentSpace: "cavern", currentPosition: [x, 0, 0] });
  }
  assert.equal(tracker.readVisitedPositions().length, 2_048);
  assert.deepEqual(tracker.readVisitedPositions()[0], [1, 0, 0], "32m steps include intermediate cells");
  tracker.observeWorld({ workspace: stage, at: 2_050, currentPosition: [1, 0, 0] });
  tracker.observeWorld({ workspace: stage, at: 2_051, currentPosition: [-32, 0, 0] });
  const trail = tracker.readVisitedPositions();
  assert.equal(trail.length, 2_048);
  assert.deepEqual(trail[0], [3, 0, 0], "revisiting the oldest cell refreshes it before eviction");
  assert.deepEqual(trail.slice(-3), [[2_048, 0, 0], [1, 0, 0], [-32, 0, 0]]);
  const file = tracker.exportExplorationLedger(2_051);
  assert.deepEqual(file.visitedPositions?.cavern, trail);
  const active = file.activeStage!;
  const route = active.routes.cavern;
  const persistedTrail = route.recentVisitedPositions;
  assert.equal(persistedTrail?.length, 256);
  assert.deepEqual(persistedTrail[0], [1_795, 0, 0]);
  const parsed = parseExplorationLedgerFile({
    ...file, activeStage: { ...active, routes: { cavern: { ...route, recentVisitedPositions: trail } } },
  });
  assert.deepEqual(parsed?.initialActiveStage?.routes.cavern.recentVisitedPositions, persistedTrail, "bounds imported trail");

  for (let i = 0; i < 32; i += 1) {
    tracker.observeWorld({ workspace: null, at: 2_052 + i, currentSpace: `space-${i}`, currentPosition: [0, 0, 0] });
  }
  assert.deepEqual(tracker.readVisitedPositions("cavern"), [], "evicts the oldest space");
  assert.deepEqual(tracker.readVisitedPositions("space-0"), [[0, 0, 0]]);
  assert.deepEqual(tracker.readVisitedPositions(), [[0, 0, 0]]);
  tracker.reset();
  assert.deepEqual(tracker.readVisitedPositions("space-0"), []);
  assert.deepEqual(tracker.readVisitedPositions(), []);
  assert.equal(tracker.exportExplorationLedger(2_084).visitedPositions, undefined);
});

it("tracks terminal movement and observed routes independently for each stage and space", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "survey" });
  const stage = workspace();
  const observe = (at: number, position: readonly [number, number, number], space = "lower", ws = stage) =>
    tracker.recordRun({ workspace: ws, at, hasToolCalls: false, currentPosition: position, currentSpace: space });
  const movement = { actions: ["travel_to", "move.step"], status: "completed", startedAt: 1_000, endedAt: 7_000,
    offlineIntervals: [{ from: 2_000, to: 3_000 }] } as const;
  tracker.recordExecution(movement);
  observe(1_000, [0, 0, 0]);
  tracker.recordExecution(movement);
  tracker.recordExecution({ actions: ["path/navigate"], status: "cancelled" });
  tracker.recordExecution({ actions: ["move_to"], status: "failed", startedAt: 10, endedAt: 9 });
  tracker.recordExecution({ actions: ["move.inspect"], status: "completed" });
  for (const [position, path, displacement, frontier, furthest, revisits, unvisitedSectors, knownCommuteM, unvisitedPathM] of [
    [[0.25, 0, 0], 0, 0.25, 0.25, [0.25, 0, 0], 0, 1, 0, 0],
    [[16, 0, 0], 16, 16, 16, [16, 0, 0], 0, 2, 0, 16],
    [[32, 0, 0], 32, 32, 32, [32, 0, 0], 0, 3, 0, 32],
    [[16, 0, 0], 48, 16, 32, [32, 0, 0], 1, 3, 16, 32],
    [[0, 0, 0], 64, 0, 32, [32, 0, 0], 2, 3, 32, 32],
  ] as const) {
    observe(8_000, position);
    const facts = tracker.runtimeFacts(8_000);
    assert.deepEqual(facts?.stageRouteFacts, { cumulativePathM: path, netDisplacementM: displacement,
      maxFrontierRadiusM: frontier, furthestPosition: furthest, revisitedSectors: revisits,
      unvisitedSectors, priorVisitedSectors: 0, knownCommuteM, unvisitedPathM,
      unvisitedSpanM: frontier, furthestUnvisitedPosition: furthest }, String(position));
    assert.equal(facts?.stageMovementExecutions, 3);
    assert.equal(facts?.stageMovementOnlineMs, 5_000);
  }
  observe(9_000, [200, 3, 5], "upper");
  assert.deepEqual(tracker.runtimeFacts(9_000)?.stageRouteFacts, { cumulativePathM: 0, netDisplacementM: 0,
    maxFrontierRadiusM: 0, furthestPosition: [200, 3, 5], revisitedSectors: 0,
    unvisitedSectors: 1, priorVisitedSectors: 0, knownCommuteM: 0, unvisitedPathM: 0,
    unvisitedSpanM: 0, furthestUnvisitedPosition: [200, 3, 5] });
  assert.equal(tracker.runtimeFacts(9_000)?.stageMovementExecutions, 3);
  // Returning to "lower" within the same open stage resumes "lower"'s trajectory without adding a cross-space jump step!
  observe(9_500, [16, 0, 0], "lower");
  assert.deepEqual(tracker.runtimeFacts(9_500)?.stageRouteFacts, { cumulativePathM: 64, netDisplacementM: 16,
    maxFrontierRadiusM: 32, furthestPosition: [32, 0, 0], revisitedSectors: 2,
    unvisitedSectors: 3, priorVisitedSectors: 0, knownCommuteM: 32, unvisitedPathM: 32,
    unvisitedSpanM: 32, furthestUnvisitedPosition: [32, 0, 0] });
  // Returning to "upper" at a distant portal [900, 3, 5] must NOT attribute the 700m cross-space jump to maxFrontierRadiusM or cumulativePathM!
  observe(9_800, [900, 3, 5], "upper");
  assert.equal(tracker.runtimeFacts(9_800)?.stageRouteFacts?.cumulativePathM, 0);
  assert.equal(tracker.runtimeFacts(9_800)?.stageRouteFacts?.maxFrontierRadiusM, 0);
  assert.equal(tracker.runtimeFacts(9_800)?.stageRouteFacts?.netDisplacementM, 0);
  observe(10_000, [-5, 1, -20], "upper", workspace({ workspaceId: "next" }));
  assert.equal(tracker.runtimeFacts(10_000)?.stageMovementExecutions, 0);
  assert.equal(tracker.runtimeFacts(10_000)?.stageMovementOnlineMs, 0);
  assert.equal(tracker.runtimeFacts(10_000)?.stageRouteFacts?.cumulativePathM, 0);
  observe(11_000, [64, 0, 0], "lower", workspace({ workspaceId: "reserve", horizon: "project" }));
  tracker.recordExecution(movement);
  assert.equal(tracker.runtimeFacts(11_000)?.stageRouteFacts, undefined);
  assert.equal(tracker.runtimeFacts(11_000)?.stageMovementExecutions, undefined);
  const revisitStage = workspace({ workspaceId: "revisit-lower" });
  for (const [position, unvisitedSectors, priorVisitedSectors, knownCommuteM, unvisitedPathM, unvisitedSpanM] of [
    [[0, 0, 0], 0, 1, 0, 0, 0],
    [[16, 0, 0], 0, 2, 16, 0, 0],
    [[32, 0, 0], 0, 3, 32, 0, 0],
    [[48, 0, 0], 1, 3, 32, 16, 16],
    [[64, 0, 0], 1, 4, 48, 16, 16],
  ] as const) {
    observe(12_000, position, "lower", revisitStage);
    const routeFacts = tracker.runtimeFacts(12_000)?.stageRouteFacts;
    assert.equal(routeFacts?.unvisitedSectors, unvisitedSectors, `revisit ${position}`);
    assert.equal(routeFacts?.priorVisitedSectors, priorVisitedSectors, `prior ${position}`);
    assert.equal(routeFacts?.knownCommuteM, knownCommuteM, `commute ${position}`);
    assert.equal(routeFacts?.unvisitedPathM, unvisitedPathM, `unvisitedPath ${position}`);
    assert.equal(routeFacts?.unvisitedSpanM, unvisitedSpanM, `unvisitedSpan ${position}`);
  }
  assert.equal(tracker.consumeVisitedDirty(), true, "marks visited sectors dirty when new sectors are discovered");
  assert.equal(tracker.consumeVisitedDirty(), false, "clears dirty flag once consumed");
  const exported = tracker.exportVisitedSectors();
  const restored = createGoalProgressTracker({ sessionKey: "restored", initialVisitedSectors: exported });
  assert.equal(restored.consumeVisitedDirty(), false, "seeded sectors start clean");
  restored.observeWorld({ workspace: workspace({ workspaceId: "mid-run", goalKind: "exploration" }),
    at: 13_000, currentSpace: "lower", currentPosition: [0, 0, 0],
    worldLedger: { carriedCounts: new Map([["boots", 1]]), carriedDurability: new Map([["boots", { remaining: 20, maximum: 91, stacks: 1 }]]) } });
  restored.observeWorld({ workspace: workspace({ workspaceId: "mid-run", goalKind: "exploration" }),
    at: 14_000, currentSpace: "lower", currentPosition: [32, 0, 0],
    worldLedger: { carriedCounts: new Map([["boots", 1]]), carriedDurability: new Map([["boots", { remaining: 18, maximum: 91, stacks: 1 }]]) } });
  assert.equal(restored.runtimeFacts(14_000)?.stageRouteFacts?.unvisitedSectors, 0, "persisted sectors survive restart");
  assert.equal(restored.runtimeFacts(14_000)?.stageRouteFacts?.knownCommuteM, 32, "mid-run observeWorld updates route immediately");
  assert.equal(restored.runtimeFacts(14_000)?.explorationDrainRates?.[0]?.consumed, 2, "mid-run observeWorld updates drain immediately");
  restored.recordRun({ workspace: workspace({ workspaceId: "mid-run", goalKind: "exploration" }),
    at: 14_500, hasToolCalls: true, currentSpace: "lower", currentPosition: [32, 0, 0],
    worldLedger: { carriedCounts: new Map([["boots", 1]]), carriedDurability: new Map([["boots", { remaining: 18, maximum: 91, stacks: 1 }]]) } });
  assert.equal(restored.runtimeFacts(14_500)?.explorationDrainRates?.[0]?.consumed, 2, "run boundary does not wipe or double-count mid-run drain");
  assert.equal(restored.runtimeFacts(14_500)?.stageRuns, 1);
});

it("accounts for online consumption separately from storage transfers, offline changes, and incomplete reads", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "supplies" });
  const stage = workspace({ needs: [{ resource: "charge", quantity: 9 }] });
  const offlineIntervals = [{ from: 250_000, to: 280_000 }];
  const observe = (at: number, space: string, counts: [number, number], tools: [number | null, number | null],
    storedTools = tools[1] === null ? 0 : 1, storageComplete = true) => {
    const wear = (remaining: number | null) => new Map(remaining === null ? [] :
      [["gauge", { remaining, maximum: 40, stacks: 1 }]]);
    tracker.recordRun({ at, workspace: stage, currentSpace: space, hasToolCalls: false, offlineIntervals, worldLedger: {
      carriedCounts: new Map([["catalog:charge", counts[0]], ["gauge", tools[0] === null ? 0 : 1]]),
      verifiedStorageCounts: new Map([["charge", counts[1]], ["gauge", storedTools]]),
      carriedDurability: wear(tools[0]), verifiedStorageDurability: wear(tools[1]),
      rememberedStorageCounts: new Map([["charge", 19]]), storageComplete,
    } });
  };
  for (const [label, at, carried, stored, heldWear, storedWear, storedTools] of [
    ["baseline", 0, 12, 0, 20, null, 0],
    ["deposit damaged tool and charges", 30_000, 8, 4, null, 20, 1],
    ["withdraw", 60_000, 12, 0, 20, null, 0],
    ["deposit to count-only bin", 90_000, 12, 0, null, null, 1],
    ["withdraw from count-only bin", 120_000, 12, 0, 20, null, 0],
  ] as const) {
    observe(at, "inner", [carried, stored], [heldWear, storedWear], storedTools);
    assert.deepEqual(tracker.runtimeFacts(at)?.sessionBurnRates ?? [], [], label);
  }
  observe(180_000, "inner", [8, 2], [14, null]);
  const first = tracker.runtimeFacts(180_000)!;
  assert.deepEqual(first.sessionBurnRates?.map(e => [e.resource, e.kind, e.consumed, e.onlineWindowMs]),
    [["catalog:charge", "count", 2, 180_000], ["gauge", "durability", 6, 180_000]]);
  assert.deepEqual(first.explorationDrainRates?.map(e => [e.resource, e.remainingCarried, e.maxDurability]),
    [["gauge", 14, 40], ["catalog:charge", 8, undefined]]);
  observe(210_000, "outer", [8, 2], [14, null]);
  assert.deepEqual(tracker.runtimeFacts(210_000)?.explorationDrainRates ?? [], []);
  observe(240_000, "outer", [7, 2], [null, null]);
  const outer = tracker.runtimeFacts(240_000)!;
  assert.deepEqual(outer.explorationDrainRates?.map(e => [e.resource, e.kind, e.consumed, e.onlineWindowMs, e.remainingCarried]),
    [["gauge", "durability", 14, 30_000, 0], ["catalog:charge", "count", 1, 30_000, 7], ["gauge", "count", 1, 30_000, 0]]);
  const reconnect = tracker.runtimeFacts(290_000, offlineIntervals)!;
  for (const [rates, consumed] of [[reconnect.sessionBurnRates, 3], [reconnect.explorationDrainRates, 1]] as const) {
    const charge = rates?.find(entry => entry.resource === "catalog:charge");
    assert.equal(charge?.consumed, consumed);
    assert.equal(charge?.remainingCarried, undefined);
    assert.equal(charge?.storedVerified, undefined);
    assert.equal(charge?.storedRemembered, undefined);
    assert.equal(rates?.find(entry => entry.kind === "durability")?.maxDurability, undefined);
  }
  observe(300_000, "outer", [1, 0], [5, null]);
  observe(310_000, "inner", [1, 0], [5, null]);
  assert.deepEqual(tracker.runtimeFacts(310_000, offlineIntervals)?.explorationDrainRates ?? [], [], "new visit to a prior space");
  observe(315_000, "inner", [0, 0], [null, null], 0, false);
  observe(330_000, "inner", [0, 0], [null, null]);
  const burn = tracker.runtimeFacts(330_000, offlineIntervals)?.sessionBurnRates;
  assert.deepEqual(burn?.map(e => [e.resource, e.kind, e.consumed, e.onlineWindowMs, e.storedVerified, e.storedRemembered]),
    [["catalog:charge", "count", 3, 300_000, 0, 19], ["gauge", "durability", 20, 300_000, 0, 0],
      ["gauge", "count", 1, 300_000, 0, 0]]);
  assert.deepEqual(tracker.runtimeFacts(2_100_000, offlineIntervals)?.sessionBurnRates ?? [], []);
});

it("reports durable copies lost and reacquired across carried and verified storage observations", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "durables" });
  const counts = (count: number) => new Map(count ? [["gauge", count]] : []);
  const wear = (copies: number, remaining: number, maximum: number) => new Map(copies ? [
    ["gauge", { remaining, maximum, stacks: copies }],
  ] : []);
  for (const [label, at, held, heldDur, heldMax, stored, storedDur, storedMax, expected] of [
    ["first reading", 0, 2, 60, 80, 1, 15, 40, undefined],
    ["deposit", 10_000, 1, 30, 40, 2, 45, 80, undefined],
    ["wear without losing a copy", 20_000, 1, 20, 40, 2, 40, 80, undefined],
    ["one depletion below threshold", 30_000, 1, 20, 40, 1, 20, 40, undefined],
    ["withdrawal", 40_000, 2, 40, 80, 0, 0, 0, undefined],
    ["two acquired copies", 50_000, 4, 120, 160, 0, 0, 0, [1, 2, 30_000]],
    ["two more depleted copies", 60_000, 2, 40, 80, 0, 0, 0, [3, 2, 40_000]],
    ["reconnect with fewer copies", 3_660_000, 0, 0, 0, 0, 0, 0, [3, 2, 40_000]],
    ["new online acquisition", 3_670_000, 0, 0, 0, 1, 40, 40, [3, 3, 50_000]],
  ] as const) {
    const offlineIntervals = [{ from: 60_000, to: 3_660_000 }];
    const bin = { counts: counts(stored), durability: wear(stored, storedDur, storedMax) };
    tracker.observeWorld({ at, workspace: at < 50_000 ? workspace() : null, offlineIntervals: at <= 60_000 ? [] : offlineIntervals,
      worldLedger: { carriedCounts: counts(held), carriedDurability: wear(held, heldDur, heldMax),
        verifiedStorageCounts: bin.counts, verifiedStorageDurability: bin.durability, verifiedContainers: new Map([["bin", bin]]) } });
    assert.deepEqual(tracker.runtimeFacts(at, offlineIntervals)?.durableDepletionFacts, expected && [{
      resource: "gauge", depletedCount: expected[0], replacedCount: expected[1], unitMaxDurability: 40, onlineWindowMs: expected[2],
    }], label);
  }
});

it("attributes verified losses only across comparable container and durability observations", () => {
  const counts = (value: number) => new Map([["cell", value]]);
  const wear = (remaining: number, stacks = 1) => new Map([["cell", { remaining, maximum: 50 * stacks, stacks }]]);
  const bins = (a: number | undefined, b: number) => new Map([
    ...(a === undefined ? [] : [["a", { counts: counts(a) }]] as const), ["b", { counts: counts(b) }] as const,
  ]);
  const compare = (before: WorldLedger, after: WorldLedger) => {
    const tracker = createGoalProgressTracker({ sessionKey: "stock" });
    for (const [at, worldLedger] of [before, after].entries()) {
      tracker.recordRun({ at, workspace: null, hasToolCalls: false, worldLedger });
    }
    return tracker.runtimeFacts(1)?.sessionBurnRates?.map(entry => [entry.kind, entry.consumed]) ?? [];
  };
  assert.deepEqual(compare(
    { carriedCounts: counts(4), verifiedContainers: new Map([["bin_a", { counts: new Map() }]]) },
    { carriedCounts: counts(0), verifiedContainers: new Map() }),
    [], "carried cells may have entered the previously empty bin before it dropped out of view");
  const initial = { carriedCounts: counts(4), verifiedStorageCounts: counts(4), verifiedContainers: bins(4, 0) };
  const deposited = { carriedCounts: counts(0), verifiedStorageCounts: counts(4), verifiedContainers: bins(undefined, 4),
    rememberedContainerKeys: new Set(["a"]) };
  assert.deepEqual(compare(initial, deposited), [], "bin A aged out while carried stock entered bin B");
  assert.deepEqual(compare({ ...deposited, carriedCounts: counts(8) }, initial), [], "newly verified bin A");
  assert.deepEqual(compare({ ...initial, verifiedStorageCounts: counts(6),
    carriedDurability: wear(4), carriedDurabilityCoveredCounts: counts(4), verifiedStorageDurability: wear(6, 1),
    verifiedContainers: new Map([["a", { counts: counts(6), durability: wear(6, 1), durabilityCoveredCounts: counts(6) }]]) },
    { carriedCounts: counts(5), verifiedStorageCounts: counts(3), carriedDurability: wear(5), carriedDurabilityCoveredCounts: counts(5), verifiedStorageDurability: wear(3, 1),
      verifiedContainers: new Map([["a", { counts: counts(3), durability: wear(3, 1), durabilityCoveredCounts: counts(3) }]]) }),
    [["count", 2], ["durability", 2]], "withdrawal with consumption and wear");
  const carriedPair = { carriedCounts: counts(2), carriedDurabilityCoveredCounts: counts(1) };
  assert.deepEqual(compare({ ...carriedPair, carriedDurability: wear(30) }, { ...carriedPair, carriedDurability: wear(10) }),
    [], "only copy A is measured before and only copy B afterward");
  assert.deepEqual(compare({ carriedCounts: counts(1), carriedDurability: wear(30) },
    { carriedCounts: counts(0), carriedDurability: new Map() }), [["durability", 30], ["count", 1]], "the single measured tool broke");
  for (const measured of [0, 1]) {
    const stored = { carriedCounts: counts(1), verifiedStorageCounts: counts(measured + 1),
      verifiedStorageDurability: measured ? wear(20) : undefined, verifiedContainers: new Map([["bin", {
        counts: counts(measured + 1), durability: measured ? wear(20) : undefined, durabilityCoveredCounts: counts(measured),
      }]]) };
    assert.deepEqual(compare({ ...stored, carriedDurability: wear(30) }, { ...stored, carriedDurability: wear(10) }),
      [], `tool swap with ${measured} measured and one count-only copy in storage`);
  }
});

it("restores a bounded online durable history without comparing holdings across a restart", () => {
  const ledger = (stock: readonly (readonly [string, number])[]): WorldLedger => ({
    carriedCounts: new Map(stock),
    carriedDurability: new Map(stock.map(([id, copies]) => [id, { remaining: 12 * copies, maximum: 30 * copies, stacks: copies }])),
  });
  let tracker = createGoalProgressTracker({ sessionKey: "durable-window" });
  const offlineIntervals = [{ from: 3_000, to: 10_003_000 }];
  const sample = (at: number, stock: readonly (readonly [string, number])[]) =>
    tracker.observeWorld({ at, workspace: null, offlineIntervals, worldLedger: ledger(stock) });
  sample(0, [["gauge", 4], ["probe", 2], ["cell", 2], ["seal", 1]]);
  sample(1_000, [["gauge", 1]]);
  sample(2_000, [["gauge", 1], ["cell", 1]]);
  assert.equal(tracker.consumeVisitedDirty({ force: true }), true);
  const file = tracker.exportExplorationLedger(2_000);
  tracker = createGoalProgressTracker({ sessionKey: "durable-window", ...parseExplorationLedgerFile(JSON.parse(JSON.stringify(file))) });
  assert.deepEqual(tracker.exportExplorationLedger(2_000), file);
  const entries = (at: number) => tracker.runtimeFacts(at, offlineIntervals)?.durableDepletionFacts?.map(entry =>
    [entry.resource, entry.depletedCount, entry.replacedCount, entry.onlineWindowMs]);
  assert.deepEqual(entries(10_003_000), [["gauge", 3, 0, 3_000], ["cell", 2, 1, 3_000], ["probe", 2, 0, 3_000]]);
  sample(10_003_000, [["probe", 10]]);
  sample(10_004_000, [["probe", 10], ["seal", 1]]);
  assert.deepEqual(entries(10_004_000), [["gauge", 3, 0, 4_000], ["cell", 2, 1, 4_000],
    ["probe", 2, 0, 4_000], ["seal", 1, 1, 4_000]], "a first sample after restart establishes fresh stock");
  // The single-event seal pair is a stale zombie after two hours, so only the
  // repeated depletions survive until the twelve-hour retention boundary.
  assert.equal(entries(53_200_000)?.length, 3, "repeated depletions remain retained at twelve online hours");
  assert.equal(entries(53_200_001), undefined, "depletions age out after twelve online hours");
  assert.equal(tracker.consumeVisitedDirty({ force: true }), true, "expired evidence is flushed");
  assert.deepEqual(tracker.exportExplorationLedger(53_200_001), { formatVersion: 1, updatedAt: 53_200_001, spaces: {} });
  for (const [i, resource] of Array.from({ length: 17 }, (_, index) => `asset_${index}`).entries()) {
    sample(54_000_000 + i * 2, [[resource, 2]]);
    sample(54_000_001 + i * 2, []);
  }
  const bounded = entries(54_000_034)!;
  assert.equal(bounded.length, 17, "16 bounded individual records plus one prefix-family rollup");
  assert.equal(bounded.some(([id]) => id === "asset_0"), false);
  assert.deepEqual(bounded.slice(0, 2).map(([id]) => id), ["asset_1", "asset_10"], "resource breaks equal-count ties");
  assert.deepEqual(bounded.at(-1), ["asset_*", 32, 0, 32],
    "game-agnostic prefix rollup summarizes the multi-slot asset family");
  tracker.consumeVisitedDirty({ force: true });
  tracker.reset();
  assert.equal(entries(54_000_034), undefined);
  assert.equal(tracker.consumeVisitedDirty({ force: true }), true, "the cleared ledger replaces the previous snapshot");
  sample(60_000_000, [["gauge", 3]]);
  sample(103_200_001, []);
  assert.equal(entries(103_200_001), undefined, "a comparison spanning more than the online window cannot date the loss");
  for (let turn = 0; turn <= 130; turn++) {
    sample(104_000_000 + turn, turn % 2 === 0 ? [["gauge", 1]] : []);
  }
  assert.deepEqual(entries(104_000_130), [["gauge", 64, 64, 128]], "each resource retains at most 128 comparable changes");
});

it("rolls namespaced durable families by local prefix instead of the namespace", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "durable-namespace" });
  const ledger = (stock: readonly (readonly [string, number])[]): WorldLedger => ({
    carriedCounts: new Map(stock),
    carriedDurability: new Map(stock.map(([id, copies]) => [id, { remaining: 12 * copies, maximum: 30 * copies, stacks: copies }])),
  });
  const sample = (at: number, stock: readonly (readonly [string, number])[]) =>
    tracker.observeWorld({ at, workspace: null, worldLedger: ledger(stock) });
  sample(0, [["my_mod:tier_helm", 4], ["my_mod:tier_boots", 4]]);
  sample(1_000, [["my_mod:tier_helm", 2], ["my_mod:tier_boots", 2]]);
  sample(2_000, [["my_mod:tier_helm", 1], ["my_mod:tier_boots", 1]]);
  const entries = tracker.runtimeFacts(2_000)?.durableDepletionFacts?.map(entry =>
    [entry.resource, entry.depletedCount, entry.replacedCount, entry.onlineWindowMs]);
  assert.deepEqual(entries?.at(-1), ["my_mod:tier_*", 6, 0, 2_000],
    "the family rollup keys by local prefix so a namespace underscore stays intact");
});

it("requires comparable complete counts and measured wear for durable changes", () => {
  const counts = (quantity: number) => new Map([["sensor", quantity]]);
  const wear = (remaining: number, maximum: number, stacks: number) => new Map([["sensor", { remaining, maximum, stacks }]]);
  const before: WorldLedger = { carriedCounts: counts(3), carriedDurability: wear(30, 120, 3) };
  const after: WorldLedger = { carriedCounts: counts(1), carriedDurability: wear(10, 40, 1) };
  const bin = { counts: counts(1), durability: wear(10, 40, 1) };
  for (const [label, start, end, expected] of [
    ["prior storage incomplete", { ...before, storageComplete: false }, after, undefined],
    ["current storage incomplete", before, { ...after, storageComplete: false }, undefined],
    ["known container disappears", { ...before, verifiedContainers: new Map([["bin", bin]]) }, after, undefined],
    ["new container covers the resource", { carriedCounts: counts(4), carriedDurability: wear(40, 160, 4) },
      { ...after, verifiedStorageCounts: bin.counts, verifiedStorageDurability: bin.durability,
      verifiedContainers: new Map([["new", bin]]) }, undefined],
    ["carried copy lacks wear", { ...before, carriedDurabilityCoveredCounts: counts(2) }, after, undefined],
    ["stored copy lacks wear", { ...before, verifiedStorageCounts: counts(1) }, { ...after, verifiedStorageCounts: counts(1) }, undefined],
    ["partial counts", { ...before, carriedCounts: undefined, partialCarriedCounts: counts(3) }, after, undefined],
    ["count loss without durability loss", before, { ...after, carriedDurability: wear(30, 40, 1) }, undefined],
    ["acquisition without an earlier depletion", after, before, undefined],
    ["aggregate carried and stored capacity", { carriedCounts: counts(1), carriedDurability: wear(20, 51, 1),
      verifiedStorageCounts: counts(2), verifiedStorageDurability: wear(40, 73, 2) },
      { ...after, verifiedStorageCounts: new Map() }, { depletedCount: 2, unitMaxDurability: 41 }],
    ["count-only zero after depletion", before, { carriedCounts: new Map() }, { depletedCount: 3, unitMaxDurability: 40 }],
    ["capacity unavailable", { ...before, carriedDurability: wear(30, 120, 0), carriedDurabilityCoveredCounts: counts(3) },
      after, { depletedCount: 2 }],
  ] as const) {
    const tracker = createGoalProgressTracker({ sessionKey: label });
    tracker.observeWorld({ at: 1, workspace: null, worldLedger: start });
    tracker.observeWorld({ at: 101, workspace: null, worldLedger: end });
    assert.deepEqual(tracker.runtimeFacts(101)?.durableDepletionFacts, expected &&
      [{ resource: "sensor", ...expected, replacedCount: 0, onlineWindowMs: 100 }], label);
  }
});

it("credits a reacquired durable resource only when its observed identity and copy coverage agree", () => {
  for (const [label, lost, acquired, other, covered, expected] of [
    ["same qualified identity", "catalog:sensor", "catalog:sensor", undefined, true, "catalog:sensor"],
    ["qualified then local", "catalog:sensor", "sensor", undefined, true, "catalog:sensor"],
    ["local then qualified", "sensor", "catalog:sensor", undefined, true, "catalog:sensor"],
    ["ambiguous local identity", "catalog:sensor", "sensor", "other:sensor", true, undefined],
    ["different qualified identity", "catalog:sensor", "other:sensor", undefined, true, undefined],
    ["new copies have partial wear", "sensor", "sensor", undefined, false, undefined],
  ] as const) {
    const tracker = createGoalProgressTracker({ sessionKey: label });
    for (const [at, names] of [[0, [lost]], [1_000, []], [2_000, [acquired]]] as const) {
      const stock = [...names, ...(other ? [other] : [])];
      tracker.observeWorld({ at, workspace: null, worldLedger: {
        carriedCounts: new Map(stock.map(name => [name, name === acquired && at === 2_000 && !covered ? 2 : 1])),
        carriedDurability: new Map(stock.map(name => [name, { remaining: 8, maximum: 10, stacks: 1 }])),
      } });
    }
    assert.deepEqual(tracker.runtimeFacts(2_000)?.durableDepletionFacts, expected ? [{
      resource: expected, depletedCount: 1, replacedCount: 1, unitMaxDurability: 10, onlineWindowMs: 2_000,
    }] : undefined, label);
  }
});

it("caps the session window at thirty online minutes and excludes ambiguous namespace transfers", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "window" });
  const offlineIntervals = [{ from: 1, to: 3_600_001 }];
  const run = (at: number, carried: [string, number][], stored: [string, number][] = []) =>
    tracker.recordRun({ at, workspace: null, hasToolCalls: false, offlineIntervals,
      worldLedger: { carriedCounts: new Map(carried), verifiedStorageCounts: new Map(stored) } });
  run(0, [["first:cell", 12], ["other:cell", 1]]);
  run(3_600_100, [["first:cell", 4], ["other:cell", 1]]);
  run(3_600_200, [["first:cell", 2], ["other:cell", 1]], [["cell", 2]]);
  assert.deepEqual(tracker.runtimeFacts(3_600_200, offlineIntervals)?.sessionBurnRates ?? [], []);
  run(3_600_300, [["first:cell", 4], ["other:cell", 1]]);
  run(5_460_000, [["first:cell", 3], ["other:cell", 1]]);
  assert.deepEqual(tracker.runtimeFacts(5_460_000, offlineIntervals)?.sessionBurnRates?.map(e => [e.consumed, e.onlineWindowMs]),
    [[1, 1_800_000]]);
  tracker.reset();
  assert.equal(tracker.runtimeFacts(5_460_000), undefined);
});

it("combines unambiguous stack aliases and withholds current balances when a subsequent reading is unavailable", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "readings" });
  const record = (at: number, counts: [string, number][], wear: [string, number, number?][]) =>
    tracker.recordRun({ at, workspace: workspace(), hasToolCalls: false, worldLedger: {
      carriedCounts: new Map(counts), carriedDurability: new Map(wear.map(([name, remaining, stacks = 1]) =>
        [name, { remaining, maximum: 10 * stacks, stacks }])),
    } });
  record(1_000, [["set:gauge", 1], ["Gauge", 2]], [["set:gauge", 8], ["Gauge", 7, 2]]);
  record(5_000, [["gauge", 1]], [["gauge", 6]]);
  let rates = tracker.runtimeFacts(5_000)?.sessionBurnRates;
  assert.deepEqual(rates?.map(entry => [entry.kind, entry.consumed, entry.remainingCarried, entry.maxDurability]),
    [["durability", 9, 6, 10], ["count", 2, 1, undefined]]);
  tracker.recordRun({ at: 6_000, workspace: null, hasToolCalls: false });
  rates = tracker.runtimeFacts(6_000)?.sessionBurnRates;
  assert.deepEqual(rates?.map(entry => [entry.kind, entry.consumed, entry.remainingCarried]),
    [["durability", 9, undefined], ["count", 2, undefined]]);
  tracker.reset();
  record(1_000, [["charge", 4]], []);
  record(1_000, [], []);
  assert.equal(tracker.runtimeFacts(1_000)?.sessionBurnRates, undefined, "no elapsed online time");
  tracker.recordRun({ at: 2_000, workspace: workspace(), hasToolCalls: false, offlineIntervals: [{ from: 500 }],
    worldLedger: { carriedCounts: new Map([["charge", 20]]) } });
  assert.equal(tracker.runtimeFacts(2_000)?.sessionBurnRates, undefined);
});

it("preserves prior online route totals across disconnects, withholds offline relocation jumps, and persists active stage state with throttled flushes", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "paused-route" });
  const stageWs = workspace({ goalKind: "exploration" });
  const common = { workspace: stageWs, hasToolCalls: false, currentSpace: "lower" };
  tracker.recordRun({ ...common, at: 1, currentPosition: [0, 0, 0] });
  tracker.recordRun({ ...common, at: 10, offlineIntervals: [{ from: 2, to: 9 }], currentPosition: [100, 0, 0] });
  const facts = tracker.runtimeFacts(10);
  assert.equal(facts?.stageRouteFacts?.cumulativePathM, 0, "offline jump never counts as walked path");
  assert.equal(facts?.stageRouteFacts?.maxFrontierRadiusM, 0, "offline relocation never inflates frontier radius");
  assert.equal(facts?.inferredGoalKind, undefined);

  // Online walk after reconnect accumulates, and a subsequent brief disconnect at the same spot keeps those totals!
  tracker.recordRun({ ...common, hasToolCalls: true, at: 20_000, offlineIntervals: [{ from: 2, to: 9 }], currentPosition: [116, 0, 0] });
  tracker.recordExecution({ actions: ["move.explore_toward"], status: "completed", startedAt: 12_000, endedAt: 18_000 });
  tracker.consumeVisitedDirty({ force: true, now: 20_000 });
  // Micro-pacing within the same 2m cell sets stage-state dirty (throttled before 15s, flushed after 15s or force).
  tracker.observeWorld({ ...common, at: 22_000, offlineIntervals: [{ from: 2, to: 9 }], currentPosition: [117, 0, 0] });
  for (let i = 0; i < 6; i += 1) {
    tracker.observeWorld({ ...common, at: 22_500 + i * 100, offlineIntervals: [{ from: 2, to: 9 }],
      currentPosition: [i % 2 === 0 ? 116.2 : 117.4, 0, 0] });
  }
  assert.equal(tracker.consumeVisitedDirty({ now: 25_000 }), false, "throttles non-sector intra-stage updates within 15s");
  assert.equal(tracker.consumeVisitedDirty({ now: 36_000 }), true, "flushes stage progress once interval elapses");
  // Brief bridge hiccup [40_000, 42_000] without relocation keeps accumulated path & frontier intact!
  const offline2 = [{ from: 2, to: 9 }, { from: 40_000, to: 42_000 }];
  tracker.recordRun({ ...common, hasToolCalls: true, at: 45_000, offlineIntervals: offline2, currentPosition: [117.4, 0, 0] });
  const afterHiccup = tracker.runtimeFacts(45_000, offline2);
  assert.ok(Math.abs((afterHiccup?.stageRouteFacts?.cumulativePathM ?? 0) - 23.8) < 1e-6, "brief hiccup preserves 23.8m online travel");
  assert.ok(Math.abs((afterHiccup?.stageRouteFacts?.unvisitedPathM ?? 0) - 20) < 1e-6, "16m + 4m cell allowance in [116,118) = 20m unvisited");
  assert.ok(Math.abs((afterHiccup?.stageRouteFacts?.knownCommuteM ?? 0) - 3.8) < 1e-6, "excess 3.8m micro-pacing in [116,118) overflows into knownCommuteM");
  assert.equal(afterHiccup?.stageRuns, 2);

  // Export & hydrate full ledger file (spaces + activeStage) across daemon restart.
  const ledgerFile = tracker.exportExplorationLedger(45_000);
  const parsed = parseExplorationLedgerFile(ledgerFile);
  assert.equal(parseExplorationLedgerFile(null), undefined);
  assert.equal(parseExplorationLedgerFile({ spaces: "bad" }), undefined);
  assert.deepEqual(parseExplorationLedgerFile({ spaces: { s: [123, "bad"] }, activeStage: {
    workspaceId: "ws_1", startedAt: 1, spaceStartedAt: 1, runs: 1, movementExecutions: 0, movementOnlineMs: 0,
    routes: { bad: { origin: "bad" } },
  } })?.initialActiveStage?.routes, {});
  const hydrated = createGoalProgressTracker({ sessionKey: "paused-route", ...parsed });
  assert.equal(hydrated.consumeVisitedDirty(), false, "hydrated state starts clean");
  // Post-restart position jump (while daemon was stopped) is discontinuous: does not add fake walk distance, keeps prior totals!
  hydrated.recordRun({ ...common, hasToolCalls: true, at: 60_000, offlineIntervals: offline2, currentPosition: [117.4, 0, 0] });
  const resumed = hydrated.runtimeFacts(60_000, offline2);
  assert.equal(resumed?.stageRuns, 3, "preserves stageRuns across restart");
  assert.equal(resumed?.stageMovementExecutions, 1, "preserves movement executions across restart");
  assert.equal(resumed?.stageMovementOnlineMs, 6_000, "preserves movement online ms across restart");
  assert.equal(resumed?.stageRouteFacts?.cumulativePathM, afterHiccup?.stageRouteFacts?.cumulativePathM);

  // Unverified space across disconnect still withholds route facts until space is observed again, and marks recovery discontinuous.
  hydrated.recordRun({ workspace: stageWs, hasToolCalls: false, at: 70_000,
    offlineIntervals: [...offline2, { from: 62_000, to: 68_000 }], currentPosition: [300, 0, 0] });
  assert.equal(hydrated.runtimeFacts(70_000)?.stageRouteFacts, undefined);
  hydrated.recordRun({ workspace: stageWs, hasToolCalls: false, at: 72_000,
    offlineIntervals: [...offline2, { from: 62_000, to: 68_000 }], currentSpace: "lower", currentPosition: [500, 0, 0] });
  assert.equal(hydrated.runtimeFacts(72_000)?.stageRouteFacts?.cumulativePathM, afterHiccup?.stageRouteFacts?.cumulativePathM,
    "reconnect after withheld-space gap does not count relocation as walked path");
  assert.equal(hydrated.runtimeFacts(72_000)?.stageRouteFacts?.netDisplacementM, 0);
  hydrated.recordRun({ workspace: workspace({ workspaceId: "check-lower" }), hasToolCalls: false,
    at: 75_000, currentSpace: "lower", currentPosition: [300, 0, 0] });
  assert.equal(hydrated.runtimeFacts(75_000)?.stageRouteFacts?.unvisitedSectors, 1);
  assert.equal(hydrated.runtimeFacts(75_000)?.stageRouteFacts?.priorVisitedSectors, 0);
  hydrated.recordRun({ workspace: null, hasToolCalls: false, at: 80_000 });
  assert.equal(hydrated.exportExplorationLedger(80_000).activeStage, undefined, "closed/empty stage omits activeStage");
});

it("keeps transition losses in session burn and out of the incoming stage or space", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "transition" });
  for (const [at, stage, space, count, expectedBurn] of [
    [0, "one", "lower", 8, undefined], [100, "two", "lower", 7, 1], [200, "two", "upper", 5, 3],
  ] as const) {
    tracker.recordRun({ at, workspace: workspace({ workspaceId: stage }), currentSpace: space, hasToolCalls: false,
      worldLedger: { carriedCounts: new Map([["part", count]]) } });
    const facts = tracker.runtimeFacts(at);
    assert.equal(facts?.sessionBurnRates?.[0]?.consumed, expectedBurn, stage + space);
    assert.equal(facts?.explorationDrainRates, undefined, stage + space);
  }
});

it("withholds current balances at the start of a disconnect", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "disconnect" });
  for (const [at, remaining] of [[0, 8], [100, 5]]) {
    tracker.recordRun({ at, workspace: null, hasToolCalls: false, worldLedger: {
      carriedCounts: new Map([["gauge", 1]]), carriedDurability: new Map([["gauge", { remaining, maximum: 10, stacks: 1 }]]),
      verifiedStorageCounts: new Map([["gauge", 0]]), rememberedStorageCounts: new Map([["gauge", 4]]),
    } });
  }
  const rate = tracker.runtimeFacts(200, [{ from: 200 }])?.sessionBurnRates?.[0];
  assert.equal(rate?.consumed, 3);
  assert.equal(rate.remainingCarried, undefined);
  assert.equal(rate.maxDurability, undefined);
  assert.equal(rate.storedVerified, undefined);
  assert.equal(rate.storedRemembered, undefined);
});

it("expires each online loss exactly thirty minutes after its timestamp", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "expiration" });
  for (const [at, count] of [[0, 6], [1_000, 4], [9_000, 1]]) {
    tracker.recordRun({ at, workspace: null, hasToolCalls: false, worldLedger: { carriedCounts: new Map([["cell", count]]) } });
  }
  assert.equal(tracker.runtimeFacts(1_801_000)?.sessionBurnRates?.[0]?.consumed, 3);
  assert.equal(tracker.runtimeFacts(1_805_000)?.sessionBurnRates?.[0]?.consumed, 3);
});

it("keeps the full hour of stage drain as session losses roll out of the window", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "hour" });
  const stage = workspace();
  for (let minute = 0; minute <= 60; minute++) {
    tracker.recordRun({ at: minute * 60_000, workspace: stage, hasToolCalls: false,
      worldLedger: { carriedCounts: new Map([["part", 60 - minute]]) } });
  }
  const facts = tracker.runtimeFacts(3_600_001);
  assert.deepEqual(facts?.explorationDrainRates?.map(row => [row.consumed, row.onlineWindowMs]), [[60, 3_600_001]]);
  assert.deepEqual(facts?.sessionBurnRates?.map(row => [row.consumed, row.onlineWindowMs]), [[30, 1_800_000]]);
});

it("retains high-frequency losses and counts revisits beyond 512 distinct sectors in a long-running stage", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "long-stage" });
  const ws = workspace({ goalKind: "general", needs: [{ resource: "charge", quantity: 8 }] });
  for (let i = 0; i <= 650; i++) {
    tracker.recordRun({ at: 1_000 + i, workspace: ws, hasToolCalls: false, currentPosition: [Math.min(i, 513) * 16, 0, 0],
      worldLedger: { carriedCounts: new Map([["charge", 650 - i]]) } });
  }
  tracker.recordRun({ at: 2_000, workspace: ws, hasToolCalls: false, currentPosition: [512 * 16, 0, 0] });
  const facts = tracker.runtimeFacts(2_000);
  assert.equal(facts?.sessionBurnRates?.[0]?.consumed, 650);
  assert.equal(facts?.stageRouteFacts?.revisitedSectors, 1);
  assert.equal(facts?.inferredGoalKind, undefined, "the Agent supplied a goal kind");
});

it("infers only evidenced stage kinds and counts declared resupply targets once per recent stage", () => {
  const tracker = createGoalProgressTracker({ sessionKey: "kinds" });
  for (const [label, actions, distance, needs, expected] of [
    ["no evidence", [], 0, [], undefined],
    ["explicit survey action", ["field/explore_toward"], 0, [], "exploration"],
    ["observed travel", [], 64, [], "exploration"],
    ["revisited commute", [], 64, [], undefined],
    ["small frontier", [], 24, [], undefined],
    ["construction trip", ["field.place_part"], 64, [], undefined],
    ["production trip", ["field.craft"], 64, [], undefined],
    ["qualified gathering action", ["field/collect-parts"], 0, [], "gathering"],
    ["construction dominates", ["collect", "place", "build"], 0, [], undefined],
    ["declared need", [], 0, [{ resource: "fiber", quantity: 2 }], "gathering"],
  ] as const) {
    const ws = workspace({ workspaceId: label, needs: [...needs] });
    tracker.recordRun({ workspace: ws, at: 1, hasToolCalls: true, currentPosition: [0, 0, 0] });
    for (const action of actions) tracker.recordAction(action);
    tracker.recordRun({ workspace: { ...ws, lastProgressAt: 2_000 }, at: 2, hasToolCalls: true, currentPosition: [distance, 0, 0] });
    assert.equal(tracker.runtimeFacts(2)?.inferredGoalKind, expected, label);
  }
  tracker.reset();
  const declare = (workspaceId: string, quantity: number, horizon: WorkingContext["horizon"] = "stage") =>
    tracker.recordRun({ workspace: workspace({ workspaceId, horizon, needs: [{ resource: "Fiber", quantity }] }),
      at: quantity * 1_000, hasToolCalls: false });
  declare("reserve", 90, "project");
  declare("a", 2);
  declare("b", 4);
  declare("b", 6);
  assert.deepEqual(tracker.runtimeFacts(6_000)?.recurringResupplyFacts ?? [], []);
  for (const [id, quantity] of [["c", 8], ["d", 10], ["e", 12]] as const) declare(id, quantity);
  assert.deepEqual(tracker.runtimeFacts(12_000)?.recurringResupplyFacts,
    [{ resource: "fiber", stageCount: 5, quantities: [12, 10, 8, 6] }]);
  for (let i = 0; i < 12; i++) {
    tracker.recordRun({ workspace: workspace({ workspaceId: `inspection-${i}` }), at: 13_000 + i, hasToolCalls: false });
  }
  assert.deepEqual(tracker.runtimeFacts(14_000)?.recurringResupplyFacts ?? [], []);
});

describe("createGoalProgressTracker", () => {
  it("does not infer consumption or remaining stock from partial carried counts or wear", () => {
    const ws = workspace({ goalKind: "exploration" });
    const wear = (remaining: number) => new Map([["pick", { remaining, maximum: 40, stacks: 1 }]]);
    const complete = (ration: number, remaining: number): WorldLedger => ({
      carriedCounts: new Map([["ration", ration], ["pick", 1]]),
      carriedDurability: wear(remaining),
    });
    const partialCounts = new Map([["ration", 1]]);
    for (const [label, partial] of [
      ["count and wear", { partialCarriedCounts: partialCounts, partialCarriedDurability: wear(5) }],
      ["count only", { partialCarriedCounts: partialCounts }],
      ["wear only", { partialCarriedDurability: wear(5) }],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label });
      for (const [at, worldLedger, expected] of [
        [1_000, complete(6, 30), undefined],
        [2_000, partial, undefined],
        [3_000, complete(4, 26), undefined],
        [4_000, complete(3, 20), [["pick", 6, 20], ["ration", 1, 3]]],
        [5_000, partial, [["pick", 6, undefined], ["ration", 1, undefined]]],
      ] as const) {
        tracker.observeWorld({ workspace: ws, at, worldLedger });
        const facts = tracker.runtimeFacts(at);
        for (const rates of [facts?.explorationDrainRates, facts?.sessionBurnRates]) {
          assert.deepEqual(rates?.map(r => [r.resource, r.consumed, r.remainingCarried]), expected, `${label} at ${at}`);
        }
      }
    }
  });

  it("validates persisted history sections independently and bounds their windows", () => {
    const stagnation = { zeroNewSectorStages: 2, cumulativeKnownPathM: 64 };
    const need = { resource: "ore", quantity: 2 };
    const closed = { workspaceId: "gather", goalKind: "gathering", onlineMs: 60_000 };
    for (const [label, raw, expected] of [
      ["malformed JSON text", "{", undefined],
      ["invalid section types", { spaceStagnation: [], recentStageNeeds: {}, recentClosedStages: "invalid" }, undefined],
      ["valid stagnation only", { spaceStagnation: { " CAVERN ": stagnation } }, { initialSpaceStagnation: { cavern: stagnation } }],
      ["valid needs only", { recentStageNeeds: [{ workspaceId: "gather", needs: [need] }] },
        { initialRecentStageNeeds: [{ workspaceId: "gather", needs: [need] }] }],
      ["valid closed stage only", { recentClosedStages: [closed] }, { initialRecentClosedStages: [closed] }],
      ["invalid stagnation", { spaceStagnation: Object.fromEntries([
        null, stagnation, { ...stagnation, zeroNewSectorStages: "2" }, { ...stagnation, zeroNewSectorStages: 1.5 },
        { ...stagnation, zeroNewSectorStages: 0 }, { ...stagnation, cumulativeKnownPathM: "64" },
        { ...stagnation, cumulativeKnownPathM: Infinity }, { ...stagnation, cumulativeKnownPathM: -1 },
      ].map((value, i) => [i === 1 ? " " : `space-${i}`, value])) }, undefined],
      ["invalid needs", { recentStageNeeds: [
        null, { workspaceId: 1, needs: [] }, { workspaceId: " ", needs: [] }, { workspaceId: "invalid", needs: {} },
        { workspaceId: "gather", needs: [null, { ...need, resource: 1 }, { ...need, resource: " " },
          { ...need, quantity: "2" }, { ...need, quantity: Infinity }, { ...need, quantity: 0 }, { ...need, note: 1 }] },
      ] }, undefined],
      ["invalid closed stages", { recentClosedStages: [
        null, { ...closed, workspaceId: 1 }, { ...closed, workspaceId: "" }, { ...closed, onlineMs: "60000" },
        { ...closed, onlineMs: NaN }, { ...closed, onlineMs: -1 }, { ...closed, goalKind: "invalid" },
      ] }, undefined],
    ] as const) assert.deepEqual(parseExplorationLedgerFile(raw), expected, label);

    const parsed = parseExplorationLedgerFile({
      spaceStagnation: Object.fromEntries(Array.from({ length: 34 }, (_, i) => [`space-${i}`, stagnation])),
      recentStageNeeds: Array.from({ length: 14 }, (_, i) => ({ workspaceId: `stage-${i}`, needs: [] })),
      recentClosedStages: Array.from({ length: 10 }, (_, i) => ({ workspaceId: `stage-${i}`, onlineMs: 15_000 })),
    });
    assert.ok(parsed);
    assert.deepEqual(Object.keys(parsed.initialSpaceStagnation ?? {}).slice(0, 1), ["space-2"]);
    assert.equal(Object.keys(parsed.initialSpaceStagnation ?? {}).length, 32);
    assert.equal(parsed.initialRecentStageNeeds?.[0]?.workspaceId, "stage-2");
    assert.equal(parsed.initialRecentStageNeeds?.length, 12);
    assert.equal(parsed.initialRecentClosedStages?.[0]?.workspaceId, "stage-2");
    assert.equal(parsed.initialRecentClosedStages?.length, 8);

    const tracker = createGoalProgressTracker({ sessionKey: "bounded", ...parsed,
      initialVisitedSectors: { cavern: ["0,0", "2,0"] } });
    const resumed = workspace({ workspaceId: "stage-2", goalKind: "exploration" });
    const fresh = workspace({ workspaceId: "fresh", goalKind: "gathering" });
    tracker.observeWorld({ workspace: resumed, at: 1_000, currentSpace: "cavern", currentPosition: [0, 0, 0] });
    tracker.observeWorld({ workspace: resumed, at: 2_000, currentPosition: [32, 0, 0] });
    tracker.observeWorld({ workspace: fresh, at: 16_000 });
    tracker.observeWorld({ workspace: null, at: 31_000 });
    const bounded = tracker.exportExplorationLedger(31_000);
    assert.equal(Object.keys(bounded.spaceStagnation ?? {}).length, 32);
    assert.equal(bounded.spaceStagnation?.["space-2"], undefined);
    assert.deepEqual(bounded.spaceStagnation?.cavern, { zeroNewSectorStages: 1, cumulativeKnownPathM: 32 });
    assert.equal(bounded.recentStageNeeds?.length, 12);
    assert.equal(bounded.recentStageNeeds?.[0]?.workspaceId, "stage-4");
    assert.equal(bounded.recentClosedStages?.length, 8);
    assert.equal(bounded.recentClosedStages?.[0]?.workspaceId, "stage-4");
    assert.deepEqual(bounded.recentClosedStages?.slice(-2), [
      { workspaceId: "stage-2", goalKind: "exploration", onlineMs: 30_000 },
      { workspaceId: "fresh", goalKind: "gathering", onlineMs: 15_000 },
    ]);
  });

  it("round-trips exploration history with or without an open stage", () => {
    for (const open of [true, false]) {
      const tracker = createGoalProgressTracker({ sessionKey: "persist", initialVisitedSectors: { cavern: ["0,0", "2,0"] } });
      const first = workspace({ workspaceId: "first", goalKind: "gathering", needs: [{ resource: "ore", quantity: 3 }] });
      const second = workspace({ workspaceId: "second", goalKind: "production", needs: [{ resource: "ore", quantity: 6 }] });
      const third = workspace({ workspaceId: "third", needs: [{ resource: "ore", quantity: 9, note: "reserve" }] });
      const revised = { ...third, needs: [{ resource: "ore", quantity: 9, note: "survey kit" }] };
      for (const [at, ws] of [[1_000, first], [61_000, second]] as const) {
        tracker.observeWorld({ workspace: ws, at, currentSpace: "cavern", currentPosition: [0, 0, 0] });
        tracker.observeWorld({ workspace: ws, at: at + 1_000, currentPosition: [32, 0, 0] });
      }
      tracker.observeWorld({ workspace: third, at: 121_000, currentPosition: [0, 0, 0] });
      assert.equal(tracker.consumeVisitedDirty({ force: true }), true);
      tracker.observeWorld({ workspace: { ...third, needs: [{ resource: "ore", quantity: 9, note: "reserve" }] }, at: 121_500 });
      assert.equal(tracker.consumeVisitedDirty({ force: true }), false, "identical needs leave the ledger clean");
      tracker.observeWorld({ workspace: revised, at: 121_600 });
      assert.equal(tracker.consumeVisitedDirty({ force: true }), true, "updated note is persisted");
      if (!open) tracker.observeWorld({ workspace: null, at: 122_000 });

      const file = tracker.exportExplorationLedger(122_000);
      assert.equal(file.activeStage?.workspaceId, open ? "third" : undefined);
      assert.deepEqual(file.spaceStagnation, { cavern: { zeroNewSectorStages: 2, cumulativeKnownPathM: 64 } });
      assert.deepEqual(file.recentClosedStages, [
        { workspaceId: "first", goalKind: "gathering", onlineMs: 60_000 },
        { workspaceId: "second", goalKind: "production", onlineMs: 60_000 },
      ]);
      const parsed = parseExplorationLedgerFile(JSON.parse(JSON.stringify(file)));
      assert.ok(parsed);
      const restored = createGoalProgressTracker({ sessionKey: "restored", ...parsed });
      assert.deepEqual(restored.exportExplorationLedger(122_000), file);
      restored.observeWorld({ workspace: open ? revised : null, at: 123_000, currentSpace: "cavern" });
      const facts = restored.runtimeFacts(123_000);
      assert.deepEqual(facts?.recurringResupplyFacts, [{ resource: "ore", stageCount: 3, quantities: [9, 6, 3] }]);
      assert.deepEqual(facts?.recentStageMixFact, { resupplyStages: 2, resupplyOnlineMs: 120_000,
        explorationStages: 0, explorationOnlineMs: 0, windowStages: 2 });
      assert.deepEqual(facts?.spaceFrontierStagnation, { space: "cavern", zeroNewSectorStages: 2,
        cumulativeKnownPathM: 64, totalVisitedSectors: 2 });
      restored.reset();
      assert.deepEqual(restored.exportExplorationLedger(124_000), { formatVersion: 1, updatedAt: 124_000, spaces: {} });
    }
  });

  it("counts consecutive completed resupply stages since observed parent milestone progress", () => {
    const project = workspace({ workspaceId: "project", horizon: "project",
      milestones: [{ id: "m", title: "Measure", status: "pending", updatedAt: 0 }] });
    for (const [label, parentProject, secondEnd, expectedMs] of [
      ["linked project at threshold", project, 151_000, 120_000],
      ["session rework without a parent", null, 151_000, 120_000],
      ["below online threshold", project, 150_999, undefined],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label });
      const offlineIntervals = [{ from: 51_000, to: 81_000 }];
      const close = (id: string, goalKind: WorkingContext["goalKind"], start: number, end: number) => {
        const stage = workspace({ workspaceId: id, goalKind, parentWorkspaceId: parentProject?.workspaceId });
        tracker.recordRun({ workspace: stage, parentProject, at: start, hasToolCalls: true, offlineIntervals });
        tracker.recordRun({ workspace: null, parentProject, at: end, hasToolCalls: false, offlineIntervals,
          previousWorkspace: { ...stage, lifecycle: "closed", checklist: [{ id: "c", text: "Record", status: "done", updatedAt: end }] } });
      };
      const fact = (at: number) => tracker.runtimeFacts(at, offlineIntervals)?.projectReworkFact;
      close("first", "gathering", 1_000, 91_000);
      assert.equal(fact(91_000), undefined, label);
      close("second", "production", 91_000, secondEnd);
      assert.deepEqual(fact(secondEnd), expectedMs === undefined ? undefined :
        { resupplyStagesSinceParentMilestone: 2, resupplyOnlineMs: expectedMs,
          ...(parentProject && { parent: { workspaceId: "project", completedMilestones: 0 } }) }, label);
      close("third", "gathering", secondEnd, secondEnd + 60_000);
      assert.equal(fact(secondEnd + 60_000)?.resupplyStagesSinceParentMilestone, 3, label);
      if (parentProject) {
        tracker.observeWorld({ workspace: { ...project, milestones: [{ ...project.milestones![0], status: "done" }] }, at: secondEnd + 60_000 });
      } else {
        close("survey", "exploration", secondEnd + 60_000, secondEnd + 61_000);
      }
      assert.equal(fact(secondEnd + 61_000), undefined, label);
      assert.ok(tracker.runtimeFacts(secondEnd + 61_000)?.recentStageMixFact, "stage mix retains its independent history");
    }
  });

  it("restores rework evidence and its milestone baseline without promoting unconfirmed visits", () => {
    const parent = workspace({ workspaceId: "p", horizon: "project",
      milestones: [{ id: "m", title: "Verify", status: "done", updatedAt: 1 }] });
    const stage = workspace({ parentWorkspaceId: "p", goalKind: "production",
      checklist: [{ id: "s", text: "Measure", status: "done", updatedAt: 1 }] });
    for (const [label, terminal, expectedStages] of [
      ["completed", { lifecycle: "closed" }, 2],
      ["suspended", { lifecycle: "suspended" }, undefined],
      ["selected away", { lifecycle: "open" }, undefined],
      ["closed with pending work", { lifecycle: "closed", checklist: workspace().checklist }, undefined],
    ] as const) {
      let tracker = createGoalProgressTracker({ sessionKey: label });
      tracker.observeWorld({ at: 0, workspace: parent });
      tracker.observeWorld({ at: 1, workspace: stage });
      tracker.observeWorld({ at: 60_001, workspace: null });
      tracker.recordRun({ at: 60_001, workspace: null, previousWorkspace: { ...stage, ...terminal }, parentProject: parent, hasToolCalls: false });
      const restart = (now: number) => {
        const raw = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(now)));
        tracker = createGoalProgressTracker({ sessionKey: label, ...parseExplorationLedgerFile(raw) });
      };
      restart(60_001);
      const next = { ...stage, workspaceId: "second", goalKind: "gathering" as const };
      tracker.observeWorld({ at: 60_001, workspace: next, parentProject: parent });
      tracker.observeWorld({ at: 120_001, workspace: { ...next, lifecycle: "closed" }, parentProject: parent });
      assert.equal(tracker.runtimeFacts(120_001)?.projectReworkFact?.resupplyStagesSinceParentMilestone, expectedStages, label);
      restart(120_001);
      assert.equal(tracker.runtimeFacts(120_001)?.projectReworkFact?.resupplyStagesSinceParentMilestone, expectedStages, label);
      tracker.observeWorld({ at: 120_002, workspace: { ...parent, workspaceId: "different" } });
      assert.equal(tracker.runtimeFacts(120_002)?.projectReworkFact, undefined, label);
      tracker.reset();
      assert.deepEqual(tracker.exportExplorationLedger(120_003), { formatVersion: 1, updatedAt: 120_003, spaces: {} });
    }
  });

  it("uses the closing stage kind and only elapsed time after parent progress", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "late-closure" });
    const parent = workspace({ workspaceId: "p", horizon: "project", milestones: [] });
    let parentProject = parent;
    const stage = (id: string) => workspace({ workspaceId: id, parentWorkspaceId: "p",
      checklist: [{ id: "c", text: "Measure", status: "done", updatedAt: 1 }] });
    const first = stage("first");
    tracker.observeWorld({ at: 0, workspace: first, parentProject });
    parentProject = { ...parent, milestones: [{ id: "m", title: "Verify", status: "done", updatedAt: 60_000 }] };
    tracker.observeWorld({ at: 60_000, workspace: first, parentProject });
    tracker.observeWorld({ at: 90_000, workspace: null });
    tracker.recordRun({ at: 91_000, workspace: null, parentProject, hasToolCalls: false,
      previousWorkspace: { ...first, lifecycle: "closed", goalKind: "production" } });
    const second = { ...stage("second"), goalKind: "gathering" as const };
    tracker.observeWorld({ at: 100_000, workspace: second, parentProject });
    tracker.observeWorld({ at: 190_000, workspace: { ...second, lifecycle: "closed" } });
    assert.deepEqual(tracker.runtimeFacts(190_000)?.projectReworkFact, {
      resupplyStagesSinceParentMilestone: 2, resupplyOnlineMs: 120_000, parent: { workspaceId: "p", completedMilestones: 1 },
    });
    const survey = { ...stage("survey"), goalKind: "exploration" as const };
    tracker.observeWorld({ at: 190_000, workspace: survey });
    tracker.observeWorld({ at: 250_000, workspace: null });
    tracker.recordRun({ at: 250_100, workspace: null, parentProject, hasToolCalls: false,
      previousWorkspace: { ...survey, lifecycle: "closed" } });
    assert.equal(tracker.runtimeFacts(250_100)?.projectReworkFact, undefined);
  });

  it("ignores malformed fact history and bounds restored stage and resource records", () => {
    const legacy = { spaces: { lab: ["0,0"] } };
    const change = { from: 1, at: 2, delta: -2, unitMaxDurability: 12 };
    const row = { workspaceId: "s", onlineMs: 60_000, status: "completed" };
    for (const [label, projectRework, durableDepletions] of [
      ["invalid scope", { parentWorkspaceId: 42, stages: [row] }, {}],
      ["missing parent for milestone count", { completedMilestones: 1, stages: [row] }, [{ resource: "", changes: [change] }]],
      ["invalid milestone count", { parentWorkspaceId: "p", completedMilestones: 1.5, stages: [row] }, [{ resource: "a", changes: "bad" }]],
      ["invalid progress boundary", { since: -1, stages: [row] }, [null]],
      ["invalid records", { stages: [null, { ...row, onlineMs: -1 }, { ...row, status: "closed" }] },
        [{ resource: "a", changes: [null, { ...change, from: 3 }, { ...change, delta: 0 }, { ...change, delta: 1 },
          { ...change, delta: -1.5 }, { ...change, unitMaxDurability: -1 }] }]],
      ["missing milestone baseline", { parentWorkspaceId: "p", stages: [row, { ...row, workspaceId: "s2" }] }, []],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label, ...parseExplorationLedgerFile({ ...legacy, projectRework, durableDepletions }) });
      assert.equal(tracker.runtimeFacts(3)?.projectReworkFact, undefined, label);
      assert.equal(tracker.runtimeFacts(3)?.durableDepletionFacts, undefined, label);
      assert.deepEqual(tracker.exportVisitedSectors(), legacy.spaces, label);
    }
    const raw = {
      projectRework: { stages: Array.from({ length: 10 }, (_, i) => ({ ...row, workspaceId: `s${i}` })) },
      durableDepletions: Array.from({ length: 18 }, (_, i) => ({ resource: `a${i}`, changes: [change, { ...change, at: 1 }] })),
    };
    const tracker = createGoalProgressTracker({ sessionKey: "bounded", ...parseExplorationLedgerFile(raw) });
    assert.deepEqual(tracker.runtimeFacts(3)?.projectReworkFact, { resupplyStagesSinceParentMilestone: 8, resupplyOnlineMs: 480_000 });
    const entries = tracker.runtimeFacts(3)?.durableDepletionFacts;
    assert.equal(entries?.length, 16);
    assert.ok(entries?.every(entry => entry.depletedCount === 2 && entry.resource !== "a0" && entry.resource !== "a1"));
  });

  it("reports recent stage mix from distinct closed stages and online time", () => {
    const gather = workspace({ workspaceId: "gather", needs: [{ resource: "ore", quantity: 3 }] });
    const inspection = workspace({ workspaceId: "inspection", goalKind: "gathering" });
    const produce = workspace({ workspaceId: "produce", goalKind: "production" });
    const explore = workspace({ workspaceId: "explore", goalKind: "exploration" });
    const resumed = workspace({ workspaceId: "gather" });
    for (const [label, finish, expected] of [
      ["threshold reached", 165_000, { resupplyStages: 2, resupplyOnlineMs: 120_000,
        explorationStages: 1, explorationOnlineMs: 15_000, windowStages: 3 }],
      ["below threshold", 164_999, undefined],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label });
      const offlineIntervals = [{ from: 30_000, to: 50_000 }];
      tracker.recordRun({ workspace: gather, at: 1_000, hasToolCalls: true });
      for (const [at, ws] of [[11_000, inspection], [20_000, produce], [100_000, explore], [115_000, resumed]] as const) {
        tracker.observeWorld({ workspace: ws, at, offlineIntervals });
        assert.equal(tracker.runtimeFacts(at, offlineIntervals)?.recentStageMixFact, undefined, ws.workspaceId);
      }
      tracker.recordRun({ workspace: null, at: finish, hasToolCalls: false, offlineIntervals });
      assert.deepEqual(tracker.runtimeFacts(finish, offlineIntervals)?.recentStageMixFact, expected, label);
    }
    const tracker = createGoalProgressTracker({ sessionKey: "single-stage" });
    tracker.observeWorld({ workspace: produce, at: 1_000 });
    tracker.observeWorld({ workspace: null, at: 122_000 });
    assert.equal(tracker.runtimeFacts(122_000)?.recentStageMixFact, undefined, "one long resupply stage");
  });

  it("counts only substantial known-space routes and resets stagnation on a fresh sector", () => {
    for (const [label, firstDistance, reset, expected] of [
      ["qualifying closed and open stages", 32, "stage", { space: "cavern", zeroNewSectorStages: 2, cumulativeKnownPathM: 80, totalVisitedSectors: 4 }],
      ["qualifying stages with standalone reset", 32, "standalone", { space: "cavern", zeroNewSectorStages: 2, cumulativeKnownPathM: 80, totalVisitedSectors: 4 }],
      ["subthreshold closed stage", 31, "stage", undefined],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label, initialVisitedSectors: { cavern: ["0,0", "1,0", "2,0", "3,0"] } });
      const first = workspace({ workspaceId: "known-one" });
      const second = workspace({ workspaceId: "known-two" });
      tracker.observeWorld({ workspace: first, at: 1, currentSpace: " CAVERN ", currentPosition: [0, 0, 0] });
      tracker.observeWorld({ workspace: first, at: 2, currentPosition: [firstDistance, 0, 0] });
      assert.equal(tracker.runtimeFacts(2)?.spaceFrontierStagnation, undefined, label);
      tracker.observeWorld({ workspace: second, at: 3, currentPosition: [0, 0, 0] });
      tracker.observeWorld({ workspace: second, at: 4, currentPosition: [48, 0, 0] });
      assert.deepEqual(tracker.runtimeFacts(4)?.spaceFrontierStagnation, expected, label);
      if (reset === "stage") {
        tracker.observeWorld({ workspace: second, at: 5, currentSpace: "surface", currentPosition: [80, 0, 0] });
        tracker.observeWorld({ workspace: second, at: 6, currentSpace: "cavern", currentPosition: [48, 0, 0] });
        assert.deepEqual(tracker.runtimeFacts(6)?.spaceFrontierStagnation, expected, label);
        tracker.observeWorld({ workspace: second, at: 7, currentPosition: [64, 0, 0] });
      } else {
        tracker.observeWorld({ workspace: null, at: 7 });
        assert.deepEqual(tracker.runtimeFacts(7)?.spaceFrontierStagnation, expected, label);
        tracker.observeWorld({ workspace: null, at: 8, currentPosition: [64, 0, 0] });
      }
      assert.equal(tracker.runtimeFacts(8)?.spaceFrontierStagnation, undefined, label);
      assert.equal(tracker.exportExplorationLedger(8).spaceStagnation?.cavern, undefined, label);
    }
  });

  it("reports qualifying prior-space routes only within a stage with a known active space", () => {
    for (const [label, horizon, nextSpace, offlineIntervals, expected] of [
      ["known space", "stage", "surface", [], [["cavern", 48], ["hollow", 48], ["loft", 32]]],
      ["offline with no fresh space", "stage", undefined, [{ from: 20, to: 30 }], undefined],
      ["project", "project", "surface", [], undefined],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: label });
      const ws = workspace({ horizon });
      tracker.recordRun({ workspace: ws, at: 0, hasToolCalls: false });
      for (const [i, [currentSpace, distance]] of ([["loft", 32], ["hollow", 48], [" Cavern ", 48], ["cellar", 31]] as const).entries()) {
        tracker.observeWorld({ workspace: ws, at: i * 4 + 1, currentSpace, currentPosition: [0, 0, 0] });
        tracker.observeWorld({ workspace: ws, at: i * 4 + 2, currentSpace, currentPosition: [distance, 0, 0] });
      }
      tracker.observeWorld({ workspace: ws, at: 18, currentSpace: "surface", currentPosition: [0, 0, 0] });
      tracker.observeWorld({ workspace: ws, at: 19, currentSpace: "surface", currentPosition: [64, 0, 0] });
      if (offlineIntervals.length) assert.equal(tracker.runtimeFacts(40, offlineIntervals)?.priorStageSpaceRoutes, undefined, label);
      tracker.observeWorld({ workspace: ws, at: 40, currentSpace: nextSpace, offlineIntervals });
      assert.deepEqual(tracker.runtimeFacts(40, offlineIntervals)?.priorStageSpaceRoutes?.map(r => [r.space, r.cumulativePathM]), expected, label);
    }
  });

  it("reports stagnation and deliberate escalation on independent run cooldowns", () => {
    const ws = workspace();
    for (const { label, options, signalRuns, escalationRuns, lastRun } of [
      { label: "defaults", options: {}, signalRuns: [100, 130], escalationRuns: [100, 130], lastRun: 130 },
      { label: "threshold override", options: { stagnationRunsThreshold: 3, signalCooldownRuns: 10, escalationCooldownRuns: 12 }, signalRuns: [3, 13], escalationRuns: [3, 15], lastRun: 15 },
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
            "Factual progress report only.",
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
        threshold: 25,
        escalates: false,
        expectedFacts: { activeDetour: "Resupply", runsInDetour: 25 },
      },
      {
        label: "all blocked",
        ws: workspace({
          lastProgressAt: undefined,
          checklist: [{ id: "chk_1", text: "Step 1", status: "blocked", updatedAt: 1_000 }],
        }),
        threshold: 8,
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
    assert.deepEqual(tracker.runtimeFacts(50_000), { recentUnfinishedSwitches: 1, switchWindowRuns: 60 });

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

  it("tracks activeStageRuns and detects unfinished stage-switching thrashing within the default 60-run window while exempting survival_urgent and blocked stages", () => {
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

    // Run 5: switch #3 -> ws_e hits thrashing threshold (3 switches within 60 runs).
    tracker.recordRun({
      workspace: stage("ws_e", { switchKind: "reprioritize" }),
      hasToolCalls: true,
      at: 9_000,
    });
    assert.equal(tracker.runtimeFacts(10_000)?.recentUnfinishedSwitches, 3);
    assert.equal(tracker.runtimeFacts(10_000)?.switchWindowRuns, 60);
    assert.equal(tracker.consumeEscalation(), true);
    const sig = tracker.signal(10_000);
    assert.ok(sig !== undefined);
    const parsed = JSON.parse(sig.summary) as Record<string, unknown>;
    assert.equal(parsed.fact, "goal_switching_thrashing");
    assert.equal(parsed.recentUnfinishedSwitches, 3);
    assert.equal(parsed.switchWindowRuns, 60);
    assert.equal(
      parsed.note,
      "Factual switching report only; brief side-trips can use setDetour/anchors."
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

    // The three unfinished switches were recorded on runs 3, 4, and 5.
    for (let run = 8; run <= 65; run += 1) {
      const at = (run + 5) * 1_000;
      tracker.recordRun({ workspace: stage("ws_f"), hasToolCalls: true, at });
      const expected = [3, 2, 1, 0][run - 62];
      if (expected !== undefined) {
        assert.equal(tracker.runtimeFacts(at)?.recentUnfinishedSwitches, expected, `run ${run}`);
      }
    }

    // Project workspaces keep activeStageRuns at 0 and switching away from a project never counts as an unfinished stage switch.
    const proj = workspace({
      workspaceId: "ws_proj",
      horizon: "project",
      checklist: undefined,
      milestones: [{ id: "ms_1", title: "Milestone 1", status: "pending", updatedAt: 71_000 }],
    });
    tracker.recordRun({ workspace: proj, hasToolCalls: true, at: 71_000 });
    assert.equal(tracker.runtimeFacts(72_000)?.activeStageRuns, 0);
    tracker.recordRun({ workspace: stage("ws_g"), hasToolCalls: true, at: 73_000 });
    assert.equal(tracker.runtimeFacts(74_000)?.activeStageRuns, 1);
    assert.equal(tracker.runtimeFacts(74_000)?.recentUnfinishedSwitches, 0);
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
    const { approachLedgerFact: firstStage, ...firstFacts } = tracker.runtimeFacts(2)!;
    assert.equal(firstStage?.closedStagesWithoutMilestone, 1);
    assert.deepEqual(firstFacts, { stagesCompletedSinceMilestoneProgress: 1, pendingProjectMilestones: 2 });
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
    const { approachLedgerFact: freshScope, ...afterMilestone } = tracker.runtimeFacts(9)!;
    assert.equal(freshScope?.closedStagesWithoutMilestone, 0, "milestone progress on closure resets the count");
    assert.deepEqual(afterMilestone, {});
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

  it("aggregates interchangeable consumable burn rates and runway through optional resourceMetrics", () => {
    const resourceMetrics = {
      energy: {
        unit: "MJ",
        companionMetric: "surge",
        perUnit: { ration_hi: 8, ration_lo: 2 },
        excludedItems: ["tainted_ration"],
      },
      surge: {
        unit: "sMJ",
        perUnit: { ration_hi: 12.8, ration_lo: 1.2 },
        excludedItems: ["tainted_ration"],
      },
    } as const;
    const stage = workspace({
      workspaceId: "ws_metric_burn",
      goalKind: "exploration",
      needs: [{ resource: "energy", quantity: 60 }],
    });
    const tracker = createGoalProgressTracker({ sessionKey: "metric-burn", resourceMetrics });
    tracker.recordRun({
      workspace: stage,
      at: 0,
      hasToolCalls: true,
      currentSpace: "frontier",
      currentPosition: [0, 0, 0],
      worldLedger: {
        carriedOrigin: "observed",
        carriedCounts: new Map([["ration_hi", 6], ["ration_lo", 5], ["tainted_ration", 4]]),
        rememberedStorageCounts: new Map([["ration_lo", 10], ["tainted_ration", 10]]),
        storageComplete: true,
      },
    });
    tracker.recordRun({
      workspace: stage,
      at: 600_000,
      hasToolCalls: true,
      currentSpace: "frontier",
      currentPosition: [32, 0, 0],
      worldLedger: {
        carriedOrigin: "observed",
        carriedCounts: new Map([["ration_hi", 4], ["ration_lo", 2], ["tainted_ration", 1]]),
        rememberedStorageCounts: new Map([["ration_lo", 10], ["tainted_ration", 10]]),
        storageComplete: true,
      },
    });
    const facts = tracker.runtimeFacts(600_000);
    // Consumed: 2 * 8 + 3 * 2 = 22 MJ (tainted_ration excluded); remaining carried: 4 * 8 + 2 * 2 = 36 MJ; remembered: 10 * 2 = 20 MJ.
    const sessionEnergy = facts?.sessionBurnRates?.find((r) => r.kind === "metric" && r.resource === "energy");
    assert.deepEqual(sessionEnergy, {
      resource: "energy",
      kind: "metric",
      unit: "MJ",
      consumed: 22,
      onlineWindowMs: 600_000,
      remainingCarried: 36,
      storedRemembered: 20,
    });
    assert.equal(
      facts?.sessionBurnRates?.some((r) => r.kind === "metric" && r.resource === "surge"),
      false,
      "companion-only metric is omitted unless explicitly declared in needs",
    );
    const drainEnergy = facts?.explorationDrainRates?.find((r) => r.kind === "metric" && r.resource === "energy");
    assert.deepEqual(drainEnergy, {
      resource: "energy",
      kind: "metric",
      unit: "MJ",
      consumed: 22,
      onlineWindowMs: 600_000,
      remainingCarried: 36,
    });
  });

  it("separates horizontal frontier expansion from elevation-only shifts, cliff falls, and disjoint known-route chords", () => {
    // Seed both legacy 2-tuple ("-8,-5", "-4,-2") and 3-tuple ("3,7,-2", "-9,6,-13", "1,7,-2") sectors.
    const tracker = createGoalProgressTracker({
      sessionKey: "nether-frontier",
      initialVisitedSectors: {
        the_nether: ["1,7,-2", "3,7,-2", "-4,-2", "-8,-5", "-9,6,-13"],
      },
    });
    const stage1 = workspace({ workspaceId: "nether-1", goalKind: "exploration" });
    tracker.observeWorld({ workspace: stage1, at: 1_000, currentSpace: "the_nether", currentPosition: [16, 61, -26] });
    // Fall 38m vertically into lava inside already-visited horizontal column (3,-2).
    tracker.observeWorld({ workspace: stage1, at: 2_000, currentSpace: "the_nether", currentPosition: [49, 61, -27] });
    tracker.observeWorld({ workspace: stage1, at: 3_000, currentSpace: "the_nether", currentPosition: [49, 23, -27] });
    // Respawn in overworld and return to the_nether portal.
    tracker.observeWorld({ workspace: stage1, at: 4_000, currentSpace: "overworld", currentPosition: [96, 67, -238] });
    tracker.observeWorld({ workspace: stage1, at: 5_000, currentSpace: "the_nether", currentPosition: [16, 61, -26] });
    // Walk across legacy 2-tuple columns (-4,-2), (-8,-5) at y=58 and step 3m higher on (-9,-13) at y=59.
    tracker.observeWorld({ workspace: stage1, at: 6_000, currentSpace: "the_nether", currentPosition: [-56, 58, -24] });
    tracker.observeWorld({ workspace: stage1, at: 7_000, currentSpace: "the_nether", currentPosition: [-120, 58, -72] });
    tracker.observeWorld({ workspace: stage1, at: 8_000, currentSpace: "the_nether", currentPosition: [-140, 59, -195] });

    const facts1 = tracker.runtimeFacts(8_000);
    assert.equal(facts1?.stageRouteFacts?.unvisitedHorizontalSectors, 0, "0 new horizontal 16m columns entered");
    assert.equal(facts1?.stageRouteFacts?.priorHorizontalSectors, 5, "all 5 horizontal columns were already visited");
    assert.ok((facts1?.stageRouteFacts?.unvisitedSectors ?? 0) > 0, "3D elevation bands still recorded");
    assert.ok(
      (facts1?.stageRouteFacts?.unvisitedSpanM ?? Infinity) < 150,
      `disjoint touches across portal/known commute must not form a 246m chord (got ${facts1?.stageRouteFacts?.unvisitedSpanM})`,
    );

    // Stage 2 repeats >=32m horizontal travel within already-visited horizontal columns despite another ridge Y-band shift.
    const stage2 = workspace({ workspaceId: "nether-2", goalKind: "exploration" });
    tracker.observeWorld({ workspace: stage2, at: 10_000, currentSpace: "the_nether", currentPosition: [16, 61, -26] });
    tracker.observeWorld({ workspace: stage2, at: 11_000, currentSpace: "the_nether", currentPosition: [-56, 65, -24] });
    const facts2 = tracker.runtimeFacts(11_000);
    assert.equal(facts2?.spaceFrontierStagnation?.space, "the_nether");
    assert.equal(facts2?.spaceFrontierStagnation?.zeroNewSectorStages, 2, "ridge Y-band shifts do not wipe horizontal frontier stagnation");
    assert.equal(facts2?.spaceFrontierStagnation?.totalVisitedSectors, 5, "reports distinct horizontal sectors");

    // Round-trip persistence preserves horizontal sector sets and active-stage horizontal counts.
    const raw = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(11_500)));
    const restored = createGoalProgressTracker({ sessionKey: "nether-frontier", ...parseExplorationLedgerFile(raw) });
    assert.equal(restored.runtimeFacts(11_500)?.stageRouteFacts?.unvisitedHorizontalSectors, 0);
    assert.equal(restored.runtimeFacts(11_500)?.spaceFrontierStagnation?.zeroNewSectorStages, 2);

    // Entering a genuinely new horizontal sector (-15, -20) resets stagnation and replaces vertical-fall span with horizontal frontier span.
    restored.observeWorld({ workspace: stage2, at: 12_000, currentSpace: "the_nether", currentPosition: [-225, 60, -305] });
    restored.observeWorld({ workspace: stage2, at: 13_000, currentSpace: "the_nether", currentPosition: [-236, 60, -313] });
    const factsExpanded = restored.runtimeFacts(13_000);
    assert.equal(factsExpanded?.spaceFrontierStagnation, undefined, "new horizontal column clears frontier stagnation");
    assert.equal(factsExpanded?.stageRouteFacts?.unvisitedHorizontalSectors, 1);
    assert.deepEqual(factsExpanded?.stageRouteFacts?.furthestUnvisitedPosition, [-236, 60, -313]);
  });
});

describe("batch B ledger denoising and strategic facts", () => {
  const stageOf = (workspaceId: string, overrides: Partial<WorkingContext> = {}) =>
    workspace({ workspaceId, horizon: "stage", lifecycle: "open", ...overrides });

  it("subtracts deliberate disposals from count losses without hiding durability wear", () => {
    const cases: ReadonlyArray<readonly [
      string, number, number,
      { readonly disposedCounts?: ReadonlyMap<string, number>; readonly suppressCountLosses?: boolean },
      ReadonlyArray<readonly ["count" | "durability", number]>,
    ]> = [
      ["no disposal", 10, 6, {}, [["durability", 10], ["count", 4]]],
      ["partial normalized disposal", 10, 6, { disposedCounts: new Map([["Ore", 3]]) }, [["durability", 10], ["count", 1]]],
      ["full disposal clamps at zero", 10, 6, { disposedCounts: new Map([["ore", 10]]) }, [["durability", 10]]],
      ["suppressed count losses keep wear", 10, 6, { suppressCountLosses: true }, [["durability", 10]]],
    ];
    for (const [label, before, after, disposal, expected] of cases) {
      const tracker = createGoalProgressTracker({ sessionKey: `disposal-${label}` });
      const stage = stageOf("ws_disposal");
      const sample = (at: number, ore: number, remaining: number) => tracker.observeWorld({
        workspace: stage, at, ...disposal, worldLedger: {
          carriedCounts: new Map([["ore", ore], ["tool", 1]]),
          carriedDurability: new Map([["tool", { remaining, maximum: 40, stacks: 1 }]]),
        },
      });
      sample(0, before, 40);
      sample(10_000, after, 30);
      const rates = tracker.runtimeFacts(10_000)?.sessionBurnRates ?? [];
      assert.deepEqual(rates.filter(rate => rate.resource === "ore" || rate.resource === "tool")
        .map(rate => [rate.kind, rate.consumed]), expected, label);
    }
  });

  it("separates durability, metric, and count channels in approach top losses", () => {
    const resourceMetrics = { energy: { unit: "MJ", perUnit: { fuel_a: 4, fuel_b: 2 } } } as const;
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "m1", status: "active", title: "Target", updatedAt: 0 },
    ] });
    const tracker = createGoalProgressTracker({ sessionKey: "channels", resourceMetrics });
    const readings: WorldLedger[] = [
      [20, 20, 50, 40], [18, 16, 40, 30], [16, 12, 30, 20], [14, 8, 20, 10],
    ].map(([fuelA, fuelB, blocks, wear]) => ({
      carriedCounts: new Map([["fuel_a", fuelA], ["fuel_b", fuelB], ["blocks", blocks], ["tool", 1]]),
      carriedDurability: new Map([["tool", { remaining: wear, maximum: 40, stacks: 1 }]]),
    }));
    for (const [i, goalKind] of (["gathering", "production", "exploration"] as const).entries()) {
      const stage = workspace({ workspaceId: `stage-${i}`, horizon: "stage", goalKind, parentWorkspaceId: project.workspaceId });
      tracker.observeWorld({ workspace: stage, parentProject: project, at: i * 10, worldLedger: readings[i] });
      tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" }, parentProject: project,
        at: i * 10 + 10, hasToolCalls: true, worldLedger: readings[i + 1] });
    }
    assert.deepEqual(tracker.readApproachLedger()?.topLosses, [
      { resource: "tool", kind: "durability", totalConsumed: 30, meanPerStage: 10, verifiedStageRunway: 1 },
      { resource: "energy", kind: "metric", unit: "MJ", totalConsumed: 48, meanPerStage: 16, verifiedStageRunway: 4.5 },
      { resource: "blocks", kind: "count", totalConsumed: 30, meanPerStage: 10, verifiedStageRunway: 2 },
    ]);
  });

  it("withholds metric runway when a contributing item is only partially read", () => {
    const resourceMetrics = { energy: { unit: "MJ", perUnit: { fuel_a: 4, fuel_b: 2 } } } as const;
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "m1", status: "active", title: "Target", updatedAt: 0 },
    ] });
    const tracker = createGoalProgressTracker({ sessionKey: "metric-partial", resourceMetrics });
    const reading = (fuelA: number, fuelB: number, complete: boolean): WorldLedger => {
      const carried = new Map([["fuel_a", fuelA], ["fuel_b", fuelB]]);
      const container = { counts: new Map([["fuel_a", fuelA], ["fuel_b", fuelB]]) };
      const storage = complete
        ? new Map([["fuel_a", fuelA], ["fuel_b", fuelB]])
        : new Map([["fuel_b", fuelB]]);
      return { carriedCounts: carried, verifiedContainers: new Map([["bin", container]]), verifiedStorageCounts: storage };
    };
    const readings = [reading(10, 10, true), reading(8, 8, true), reading(6, 6, false)];
    for (const [i, goalKind] of (["gathering", "production"] as const).entries()) {
      const stage = workspace({ workspaceId: `stage-${i}`, horizon: "stage", goalKind, parentWorkspaceId: project.workspaceId });
      tracker.observeWorld({ workspace: stage, parentProject: project, at: i * 10, worldLedger: readings[i] });
      tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" }, parentProject: project,
        at: i * 10 + 10, hasToolCalls: true, worldLedger: readings[i + 1] });
    }
    const energy = tracker.readApproachLedger()?.topLosses.find(loss => loss.resource === "energy");
    assert.equal(energy?.kind, "metric");
    assert.equal(energy?.verifiedStageRunway, undefined,
      "a metric whose contributor is incompletely read cannot claim a reliable runway");
  });

  it("treats explicit prerequisite milestone stages as off-path investment rather than rework", () => {
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "target", status: "active", title: "Target", updatedAt: 0 },
      { id: "prereq", status: "pending", title: "Prerequisite", updatedAt: 0 },
    ], approach: { id: "a", summary: "Plan", declaredAt: 0, targetMilestoneId: "target" } });
    for (const [label, parentMilestoneId, expectedRework] of [
      ["target stage", "target", 60_000],
      ["explicit prerequisite", "prereq", 0],
      ["unscoped stage", undefined, 60_000],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: `capex-${label}` });
      const stage = workspace({ workspaceId: "g", horizon: "stage", goalKind: "gathering",
        parentWorkspaceId: project.workspaceId,
        ...(parentMilestoneId !== undefined && { parentMilestoneId }) });
      tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
      tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" },
        parentProject: project, at: 60_000, hasToolCalls: true });
      const fact = tracker.readApproachLedger()!;
      assert.equal(fact.reworkAndUpkeepOnlineMs, expectedRework, label);
      assert.equal(fact.closedStagesWithoutMilestone, 1, label);
    }
  });

  it("updates an existing stage's parent milestone without resetting its visit", () => {
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "target", status: "active", title: "Target", updatedAt: 0 },
      { id: "prereq", status: "pending", title: "Prerequisite", updatedAt: 0 },
    ], approach: { id: "a", summary: "Plan", declaredAt: 0, targetMilestoneId: "target" } });
    const tracker = createGoalProgressTracker({ sessionKey: "capex-update" });
    const stage = workspace({ workspaceId: "g", horizon: "stage", goalKind: "gathering",
      parentWorkspaceId: project.workspaceId, parentMilestoneId: "target" });
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
    tracker.observeWorld({ workspace: { ...stage, parentMilestoneId: "prereq" }, parentProject: project, at: 10_000 });
    tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, parentMilestoneId: "prereq", lifecycle: "closed" },
      parentProject: project, at: 60_000, hasToolCalls: true });
    const fact = tracker.readApproachLedger()!;
    assert.equal(fact.totalOnlineMs, 60_000, "the visit is not restarted by the updated linkage");
    assert.equal(fact.reworkAndUpkeepOnlineMs, 0, "the stage is now an explicit prerequisite");
  });

  it("keeps completed prerequisite stages out of the negative project rework fact", () => {
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "target", status: "active", title: "Target", updatedAt: 0 },
      { id: "prereq", status: "pending", title: "Prerequisite", updatedAt: 0 },
    ], approach: { id: "a", summary: "Plan", declaredAt: 0, targetMilestoneId: "target" } });
    const finish = (tracker: ReturnType<typeof createGoalProgressTracker>, id: string,
      parentMilestoneId: string | undefined, start: number) => {
      const stage = workspace({ workspaceId: id, horizon: "stage", goalKind: "gathering",
        parentWorkspaceId: project.workspaceId,
        checklist: [{ id: "c", text: "Done", status: "done", updatedAt: start }],
        ...(parentMilestoneId !== undefined && { parentMilestoneId }) });
      tracker.observeWorld({ workspace: stage, parentProject: project, at: start });
      tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" },
        parentProject: project, at: start + 70_000, hasToolCalls: true });
    };
    for (const [label, prereq, expected] of [
      ["prerequisite stages", "prereq", undefined],
      ["target stages", undefined, { resupplyStagesSinceParentMilestone: 2, resupplyOnlineMs: 140_000,
        parent: { workspaceId: "project", completedMilestones: 0 } }],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: `rework-${label}` });
      finish(tracker, "p1", prereq, 0);
      finish(tracker, "p2", prereq, 80_000);
      assert.deepEqual(tracker.runtimeFacts(150_000)?.projectReworkFact, expected, label);
    }
  });

  it("accumulates known commute per closed goal kind", () => {
    const project = workspace({ workspaceId: "project", horizon: "project", milestones: [
      { id: "m1", status: "active", title: "Target", updatedAt: 0 },
    ] });
    const tracker = createGoalProgressTracker({ sessionKey: "commute-kind", initialVisitedSectors: { cave: ["0,0"] } });
    const stage = workspace({ workspaceId: "explore", horizon: "stage", goalKind: "exploration",
      parentWorkspaceId: project.workspaceId });
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0,
      currentSpace: "cave", currentPosition: [2, 0, 2] });
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 10_000,
      currentSpace: "cave", currentPosition: [14, 0, 14] });
    tracker.recordRun({ workspace: null, previousWorkspace: { ...stage, lifecycle: "closed" },
      parentProject: project, at: 20_000, hasToolCalls: true });
    const entry = tracker.readApproachLedger()!.byGoalKind.exploration;
    assert.equal(entry?.stages, 1);
    assert.equal(Math.round(entry?.knownCommuteM ?? 0), 17);
  });

  it("accumulates interchangeable metric needs (key, unit aliases, contributors) under one recurrence key and prioritizes metric burn/storage", () => {
    const resourceMetrics = { energy: {
      unit: "energyPts", perUnit: { ration_a: 4, ration_b: 4 }, excludedItems: ["stale_ration"],
    } } as const;
    const tracker = createGoalProgressTracker({ sessionKey: "recurring-metric", resourceMetrics });
    const declare = (workspaceId: string, resource: string, quantity: number, at: number) =>
      tracker.recordRun({ workspace: workspace({ workspaceId, needs: [{ resource, quantity }] }), at, hasToolCalls: false });
    declare("a", "ration_a", 6, 1_000);
    declare("b", "energyPts", 12, 2_000);
    declare("c", "energy_pts", 18, 3_000);
    declare("d", "energy", 8, 4_000);
    declare("e", "stale_ration", 2, 5_000);
    declare("f", "stale_ration", 3, 6_000);
    declare("g", "stale_ration", 5, 7_000);
    assert.deepEqual(tracker.runtimeFacts(7_000)?.recurringResupplyFacts, [
      { resource: "stale_ration", stageCount: 3, quantities: [5, 3, 2] },
      { resource: "energy", stageCount: 4, quantities: [8, 18, 12, 6] },
    ]);

    // Declaring a unit alias ("energypts") in active needs must prioritize the
    // canonical metric entry in sessionBurnRates and count verified storage stock.
    const unitNeedProject = workspace({
      workspaceId: "proj-unit",
      horizon: "project",
      needs: [{ resource: "energypts", quantity: 12 }],
      milestones: [{ id: "m", status: "active", title: "Target", updatedAt: 0 }],
    });
    const unitNeedStage = workspace({
      workspaceId: "stg-unit",
      horizon: "stage",
      goalKind: "gathering",
      needs: [{ resource: "energypts", quantity: 12 }],
    });
    tracker.observeWorld({
      workspace: unitNeedStage,
      at: 10_000,
      worldLedger: {
        carriedCounts: new Map([["ration_a", 2], ["bulk_rock", 200], ["torch", 100], ["plank", 100], ["arrow", 100]]),
      },
    });
    tracker.observeWorld({
      workspace: unitNeedStage,
      at: 610_000,
      worldLedger: {
        carriedCounts: new Map([["ration_a", 1], ["bulk_rock", 100], ["torch", 50], ["plank", 50], ["arrow", 50]]),
        verifiedContainers: new Map([["chest_1", { counts: new Map([["ration_b", 3]]) }]]),
        verifiedStorageCounts: new Map([["ration_b", 3]]),
        storageComplete: true,
      },
    });
    const burnRates = tracker.runtimeFacts(610_000)?.sessionBurnRates ?? [];
    assert.equal(burnRates[0]?.resource, "energy", "unit-alias need must prioritize canonical metric in sessionBurnRates");
    assert.equal(burnRates[0]?.kind, "metric");
    assert.equal(burnRates[0]?.consumed, 4);

    const storageTracker = createGoalProgressTracker({ sessionKey: "storage-unit-alias", resourceMetrics });
    storageTracker.observeWorld({
      workspace: unitNeedProject,
      parentProject: unitNeedProject,
      at: 0,
      worldLedger: {
        carriedCounts: new Map([["ration_a", 0]]),
        verifiedContainers: new Map([["c1", { counts: new Map([["ration_b", 3]]) }]]),
        verifiedStorageCounts: new Map([["ration_b", 3]]),
        storageComplete: true,
      },
    });
    assert.equal(
      storageTracker.runtimeFacts(0)?.storageSummaryFact,
      "Storage distribution fact: 1 verified container(s), 0 unverified remembered container(s); all 1 declared/tracked resources have verified stored stock"
    );
  });

  it("summarizes verified and remembered container distribution only at strategic boundaries", () => {
    const project = workspace({ workspaceId: "project", horizon: "project",
      needs: [{ resource: "ore", quantity: 5 }, { resource: "fuel", quantity: 5 }],
      milestones: [{ id: "m", status: "active", title: "Target", updatedAt: 0 }] });
    const stage = workspace({ workspaceId: "stage", horizon: "stage",
      needs: [{ resource: "ore", quantity: 5 }, { resource: "fuel", quantity: 5 }] });
    const ledger: WorldLedger = {
      carriedCounts: new Map([["ore", 0]]),
      verifiedContainers: new Map([
        ["a", { counts: new Map([["ore", 4]]) }],
        ["b", { counts: new Map() }],
      ]),
      rememberedContainerKeys: new Set(["c"]),
      verifiedStorageCounts: new Map([["ore", 4]]),
      storageComplete: true,
    };
    const expected = "Storage distribution fact: 2 verified container(s), 1 unverified remembered container(s); " +
      "1 of 2 declared/tracked resources have 0 verified stored stock, 1 with verified stock";
    const projectTracker = createGoalProgressTracker({ sessionKey: "storage-project" });
    projectTracker.observeWorld({ workspace: project, parentProject: project, at: 0, worldLedger: ledger });
    assert.equal(projectTracker.runtimeFacts(0)?.storageSummaryFact, expected);

    const stageTracker = createGoalProgressTracker({ sessionKey: "storage-stage" });
    stageTracker.observeWorld({ workspace: stage, at: 0, worldLedger: ledger });
    assert.equal(stageTracker.runtimeFacts(0)?.storageSummaryFact, undefined,
      "an active stage boundary stays quiet without a pending retrospective");

    const retrospective = createGoalProgressTracker({ sessionKey: "storage-retrospective" });
    retrospective.observeWorld({ workspace: project, parentProject: project, at: 0 });
    assert.equal(retrospective.noteAffectMilestoneStalled(), true);
    retrospective.observeWorld({ workspace: stage, at: 1, worldLedger: ledger });
    assert.equal(retrospective.runtimeFacts(1)?.storageSummaryFact, expected,
      "a pending macro retrospective surfaces the distribution on an active stage");

    const metricProject = workspace({ workspaceId: "metric_project", horizon: "project",
      needs: [{ resource: "energy", quantity: 5 }],
      milestones: [{ id: "m", status: "active", title: "Target", updatedAt: 0 }] });
    const metricTracker = createGoalProgressTracker({ sessionKey: "storage-metric",
      resourceMetrics: { energy: { unit: "MJ", perUnit: { ration: 4 } } } });
    metricTracker.observeWorld({ workspace: metricProject, parentProject: metricProject, at: 0, worldLedger: {
      ...ledger, verifiedStorageCounts: new Map([["ration", 3]]),
    } });
    assert.equal(metricTracker.runtimeFacts(0)?.storageSummaryFact,
      "Storage distribution fact: 2 verified container(s), 1 unverified remembered container(s); " +
      "all 1 declared/tracked resources have verified stored stock");
  });
});

describe("stage-boundary planning escalation", () => {
  it("returns true once after an empty workspace closes and false thereafter", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "planning-empty" });
    const open = workspace();
    tracker.recordRun({ workspace: open, hasToolCalls: true, at: 1_000 });
    assert.equal(tracker.consumePlanningEscalation(), false, "open stage is not a boundary");
    tracker.recordRun({ workspace: null, hasToolCalls: true, at: 2_000 });
    assert.equal(tracker.consumePlanningEscalation(), true);
    assert.equal(tracker.consumePlanningEscalation(), false);
    tracker.recordRun({ workspace: null, hasToolCalls: true, at: 3_000 });
    assert.equal(tracker.consumePlanningEscalation(), false, "never re-arms before another open workspace");
  });

  it("re-arms on each project-workspace transition", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "planning-project" });
    const milestone = { id: "m1", status: "active" as const, title: "M1", updatedAt: 0 };
    const projectA = workspace({
      workspaceId: "project-a",
      horizon: "project",
      milestones: [milestone],
    });
    const projectB = { ...projectA, workspaceId: "project-b" };
    tracker.recordRun({ workspace: projectA, hasToolCalls: true, at: 1_000 });
    assert.equal(tracker.consumePlanningEscalation(), true);
    tracker.recordRun({ workspace: projectA, hasToolCalls: true, at: 2_000 });
    assert.equal(tracker.consumePlanningEscalation(), false);
    tracker.recordRun({ workspace: projectB, hasToolCalls: true, at: 3_000 });
    assert.equal(tracker.consumePlanningEscalation(), true);
    assert.equal(tracker.consumePlanningEscalation(), false);
  });

  it("does not clear an independent stagnation escalation", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "planning-independent",
      stagnationRunsThreshold: 1,
      escalationCooldownRuns: 1,
    });
    const project = workspace({
      workspaceId: "project-independent",
      horizon: "project",
      milestones: [{ id: "m1", status: "active", title: "M1", updatedAt: 0 }],
    });
    // A fresh project workspace arms the planning escalation and, with a
    // one-run stagnation threshold, the stagnation escalation as well.
    tracker.recordRun({ workspace: project, hasToolCalls: true, at: 1_000 });
    assert.equal(tracker.consumePlanningEscalation(), true);
    assert.equal(tracker.consumeEscalation(), true, "stagnation escalation survives");
    assert.equal(tracker.consumeEscalation(), false);
    assert.equal(tracker.consumePlanningEscalation(), false);
  });
});

describe("duration-channel retrospective and time-backed stagnation", () => {
  const MINUTE = 60_000;
  const project = workspace({
    workspaceId: "project",
    horizon: "project",
    milestones: [{ id: "m1", status: "active", title: "First milestone", updatedAt: 0 }],
  });
  const stageOf = (workspaceId: string, goalKind?: WorkingContext["goalKind"]) =>
    workspace({ workspaceId, goalKind, parentWorkspaceId: project.workspaceId });

  it("reports a duration-channel retrospective on one long open stage without three closed stages", () => {
    const checkpoints: boolean[] = [];
    const tracker = createGoalProgressTracker({
      sessionKey: "duration-single-stage",
      onMacroRetrospectiveCheckpoint: (ctx) => {
        checkpoints.push(ctx.durationGate);
      },
    });
    const stage = stageOf("long-gather", "gathering");
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
    tracker.recordSetback();
    tracker.recordSetback();
    tracker.recordRun({ workspace: stage, parentProject: project, at: 30 * MINUTE, hasToolCalls: true });
    assert.equal(tracker.peekMacroRetrospective(30 * MINUTE), undefined, "30m stays below the 45m duration gate");
    assert.equal(checkpoints.length, 0);
    tracker.recordRun({ workspace: stage, parentProject: project, at: 45 * MINUTE, hasToolCalls: true });
    const fact = tracker.readApproachLedger()!;
    assert.deepEqual([fact.closedStagesWithoutMilestone, fact.totalOnlineMs], [0, 2_700_000]);
    assert.deepEqual(checkpoints, [true]);
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["repeated_setbacks"]);
  });

  it("reports stage_stalled on a long open general stage once twenty tool runs have passed", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "duration-stage-stalled" });
    const stage = stageOf("long-general");
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
    for (let run = 1; run < 20; run++) {
      tracker.recordRun({ workspace: stage, parentProject: project, at: run * 150_000, hasToolCalls: true });
    }
    assert.equal(tracker.peekMacroRetrospective(), undefined,
      "nineteen runs still pass the duration gate but stay below the run floor");
    tracker.recordRun({ workspace: stage, parentProject: project, at: 20 * 150_000, hasToolCalls: true });
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["stage_stalled"]);
  });

  it("excludes offline and paused intervals from the duration channel", () => {
    for (const [label, key] of [
      ["offline", "offlineIntervals"], ["paused", "pausedIntervals"],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: `duration-${label}` });
      const stage = stageOf(`wall-clock-${label}`, "gathering");
      tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
      const gaps = [{ from: 0, to: 3_000_000 }];
      tracker.recordRun({ workspace: stage, parentProject: project, at: 60 * MINUTE, hasToolCalls: true,
        [key]: gaps });
      assert.equal(tracker.readApproachLedger(60 * MINUTE, gaps)?.totalOnlineMs, 600_000, label);
      assert.equal(tracker.peekMacroRetrospective(), undefined, label);
    }
  });

  it("holds the duration channel on its online cooldown and re-fires after it elapses", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "duration-cooldown" });
    const stage = stageOf("long-gather", "gathering");
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
    tracker.recordSetback();
    tracker.recordSetback();
    tracker.recordRun({ workspace: stage, parentProject: project, at: 45 * MINUTE, hasToolCalls: true });
    assert.deepEqual(tracker.consumeMacroRetrospective()?.triggerReasons, ["repeated_setbacks"]);
    assert.equal(tracker.peekMacroRetrospective(), undefined, "consumed");
    tracker.recordSetback();
    tracker.recordSetback();
    tracker.recordRun({ workspace: stage, parentProject: project, at: 46 * MINUTE, hasToolCalls: true });
    assert.equal(tracker.peekMacroRetrospective(), undefined, "one online minute is below the 45-minute cooldown");
    tracker.recordRun({ workspace: stage, parentProject: project, at: 90 * MINUTE, hasToolCalls: true });
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["repeated_setbacks"],
      "45 further online minutes elapse the cooldown");
  });

  it("restores the duration baseline so a skipped retrospective stays pending", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "duration-restore" });
    const stage = stageOf("long-gather", "gathering");
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
    tracker.recordSetback();
    tracker.recordSetback();
    tracker.recordRun({ workspace: stage, parentProject: project, at: 45 * MINUTE, hasToolCalls: true });
    const before = tracker.peekMacroRetrospective()!.triggerReasons;
    const consumed = tracker.consumeMacroRetrospective()!;
    assert.equal(tracker.peekMacroRetrospective(), undefined);
    assert.equal(tracker.exportExplorationLedger(45 * MINUTE).approachLedger?.lastRetrospectiveAtOnlineMs, 2_700_000);
    consumed.restore();
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, before);
    assert.equal(tracker.exportExplorationLedger(45 * MINUTE).approachLedger?.lastRetrospectiveAtOnlineMs, undefined,
      "restore reverts the duration baseline");
  });

  it("round-trips the duration baseline and loads legacy state without it", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "duration-persist" });
    const stage = stageOf("long-gather", "gathering");
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 0 });
    tracker.recordSetback();
    tracker.recordSetback();
    tracker.recordRun({ workspace: stage, parentProject: project, at: 45 * MINUTE, hasToolCalls: true });
    tracker.consumeMacroRetrospective();
    const file = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(45 * MINUTE)));
    assert.equal(file.approachLedger.lastRetrospectiveAtOnlineMs, 2_700_000);
    const restored = createGoalProgressTracker({ sessionKey: "duration-persist-restored", ...parseExplorationLedgerFile(file) });
    assert.equal(restored.exportExplorationLedger(45 * MINUTE).approachLedger?.lastRetrospectiveAtOnlineMs, 2_700_000);
    const legacy = { ...file.approachLedger };
    delete legacy.lastRetrospectiveAtOnlineMs;
    const legacyOptions = parseExplorationLedgerFile({ formatVersion: 1, updatedAt: 45 * MINUTE, spaces: {}, approachLedger: legacy });
    assert.ok(legacyOptions?.initialApproachLedger);
    const legacyTracker = createGoalProgressTracker({ sessionKey: "duration-legacy", ...legacyOptions });
    assert.equal(legacyTracker.readApproachLedger()?.totalOnlineMs, 2_700_000);
    assert.equal(legacyTracker.exportExplorationLedger(45 * MINUTE).approachLedger?.lastRetrospectiveAtOnlineMs, undefined);
  });

  it("clears a pending stall and restarts the duration cooldown when the approach is reaffirmed", () => {
    const approvedProject = { ...project, approach: { id: "a", summary: "Plan", declaredAt: 0, targetMilestoneId: "m1" } };
    const tracker = createGoalProgressTracker({ sessionKey: "duration-reaffirm" });
    const stage = stageOf("long-general");
    tracker.observeWorld({ workspace: stage, parentProject: approvedProject, at: 0 });
    for (let run = 1; run <= 20; run++) {
      tracker.recordRun({ workspace: stage, parentProject: approvedProject, at: run * 135_000, hasToolCalls: true });
    }
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["stage_stalled"]);
    const reaffirmedProject = { ...approvedProject,
      approach: { ...approvedProject.approach, reaffirmedAt: 45 * MINUTE } };
    tracker.observeWorld({ workspace: reaffirmedProject, at: 45 * MINUTE });
    assert.equal(tracker.peekMacroRetrospective(), undefined, "reaffirming clears the pending stall");
    assert.equal(tracker.exportExplorationLedger(45 * MINUTE).approachLedger?.lastRetrospectiveAtOnlineMs, 2_700_000);
    tracker.recordRun({ workspace: stage, parentProject: reaffirmedProject, at: 45 * MINUTE + 1, hasToolCalls: true });
    assert.equal(tracker.peekMacroRetrospective(), undefined, "the cooldown restarts from the reaffirmed baseline");
    tracker.recordRun({ workspace: stage, parentProject: reaffirmedProject, at: 90 * MINUTE + 1, hasToolCalls: true });
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["stage_stalled"]);
  });

  it("reports time-backed stagnation and escalation after twenty tool runs and fifteen online minutes", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "time-stagnation" });
    const ws = workspace();
    for (let run = 1; run < 20; run++) {
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: run * MINUTE });
    }
    assert.equal(tracker.signal(19 * MINUTE), undefined, "nineteen runs stay below the run floor");
    assert.equal(tracker.consumeEscalation(), false);
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 20 * MINUTE });
    const signal = tracker.signal(20 * MINUTE);
    assert.ok(signal);
    const facts = JSON.parse(signal.summary);
    assert.equal(facts.fact, "goal_progress_stagnation");
    assert.equal(facts.runsSinceLastProgress, 20);
    assert.equal(facts.onlineMinutesSinceProgress, 20);
    assert.equal(tracker.consumeEscalation(), true);
  });

  it("does not treat long elapsed time alone as stagnation below twenty tool runs", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "time-run-floor" });
    const ws = workspace();
    for (let run = 1; run <= 19; run++) {
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: run * 2 * MINUTE });
    }
    assert.equal(tracker.signal(19 * 2 * MINUTE), undefined);
    assert.equal(tracker.consumeEscalation(), false);
  });

  it("excludes offline and paused intervals from time-backed stagnation", () => {
    for (const [label, key] of [
      ["offline", "offlineIntervals"], ["paused", "pausedIntervals"],
    ] as const) {
      const tracker = createGoalProgressTracker({ sessionKey: `time-gap-${label}` });
      const ws = workspace();
      const gaps = [{ from: 0, to: 1_190_000 }];
      for (let run = 1; run <= 20; run++) {
        tracker.recordRun({ workspace: ws, hasToolCalls: true, at: run * MINUTE, [key]: gaps });
      }
      assert.equal(tracker.signal(20 * MINUTE), undefined, `${label} without explicit signal gaps`);
      assert.equal(tracker.signal(20 * MINUTE, gaps), undefined, `${label} with explicit signal gaps`);
      assert.equal(tracker.consumeEscalation(), false, label);
    }
  });

  it("holds time-backed signals and escalations on their run cooldowns", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "time-cooldown" });
    const ws = workspace();
    for (let run = 1; run <= 20; run++) {
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: run * MINUTE });
    }
    assert.ok(tracker.signal(20 * MINUTE));
    assert.equal(tracker.consumeEscalation(), true);
    tracker.recordRun({ workspace: ws, hasToolCalls: true, at: 21 * MINUTE });
    assert.equal(tracker.signal(21 * MINUTE), undefined, "signal cooldown holds");
    assert.equal(tracker.consumeEscalation(), false, "escalation cooldown holds");
    for (let run = 22; run <= 50; run++) {
      tracker.recordRun({ workspace: ws, hasToolCalls: true, at: run * MINUTE });
    }
    assert.ok(tracker.signal(50 * MINUTE), "the signal re-fires after thirty run steps");
    assert.equal(tracker.consumeEscalation(), true, "the escalation re-arms after thirty run steps");
  });

  it("reports both channels without mutating the observed workspace", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "duration-facts-only" });
    const checked = Object.freeze(workspace({
      workspaceId: "frozen",
      goalKind: "general",
      parentWorkspaceId: project.workspaceId,
      checklist: [
        { id: "chk_1", text: "Step 1", status: "pending", updatedAt: 1_000 },
        { id: "chk_2", text: "Step 2", status: "done", updatedAt: 1_000 },
      ],
      milestones: [{ id: "ms", title: "M", status: "pending", updatedAt: 1_000 }],
    }));
    const before = JSON.stringify(checked);
    tracker.observeWorld({ workspace: checked, parentProject: project, at: 0 });
    for (let run = 1; run <= 20; run++) {
      tracker.recordRun({ workspace: checked, parentProject: project, at: run * 135_000, hasToolCalls: true });
    }
    assert.deepEqual(tracker.peekMacroRetrospective()?.triggerReasons, ["stage_stalled"]);
    assert.ok(tracker.signal(20 * 135_000));
    assert.equal(JSON.stringify(checked), before, "facts never rewrite the observed workspace");
  });

  it("tracks cross-stage space frontier envelope across octants and restores legacy ledgers without spaceOrigins", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "frontier-envelope" });
    const stage1 = workspace({ workspaceId: "stage-1", goalKind: "exploration" });
    const stage2 = workspace({ workspaceId: "stage-2", goalKind: "exploration" });
    tracker.observeWorld({ workspace: stage1, currentSpace: "overworld", currentPosition: [0, 64, 0], at: 1_000 });
    tracker.observeWorld({ workspace: stage1, currentSpace: "overworld", currentPosition: [31, 68, -197], at: 2_000 });
    tracker.observeWorld({ workspace: stage2, currentSpace: "overworld", currentPosition: [88, 50, 0], at: 3_000 });
    tracker.observeWorld({ workspace: stage2, currentSpace: "overworld", currentPosition: [-44, 76, 0], at: 4_000 });

    const envelope = tracker.runtimeFacts(4_000)?.spaceFrontierEnvelope;
    assert.deepEqual(envelope, {
      space: "overworld",
      origin: [0, 64, 0],
      totalHorizontalSectors: 4,
      maxRadiusM: 199,
      bearings: [
        { octant: "-Z", maxRadiusM: 199, furthestPosition: [31, 68, -197] },
        { octant: "+X", maxRadiusM: 88, furthestPosition: [88, 50, 0] },
        { octant: "-X", maxRadiusM: 44, furthestPosition: [-44, 76, 0] },
      ],
    });

    const exported = tracker.exportExplorationLedger(4_000);
    assert.deepEqual(exported.spaceOrigins, { overworld: [0, 64, 0] });

    // Round-trip via parseExplorationLedgerFile preserves spaceOrigins.
    const parsed = parseExplorationLedgerFile(exported);
    assert.deepEqual(parsed?.initialSpaceOrigins, { overworld: [0, 64, 0] });

    // Legacy ledger without spaceOrigins falls back cleanly to persisted sector centers
    // even when the first post-restart observation occurs far from the historical origin.
    const legacyParsed = parseExplorationLedgerFile({
      formatVersion: 1,
      updatedAt: 5_000,
      spaces: { the_nether: ["0,8,0", "0,8,-13"] },
    });
    const legacyTracker = createGoalProgressTracker({ sessionKey: "legacy-envelope", ...legacyParsed });
    legacyTracker.observeWorld({ workspace: stage2, currentSpace: "the_nether", currentPosition: [8, 68, -200], at: 6_000 });
    const legacyEnvelope = legacyTracker.runtimeFacts(6_000)?.spaceFrontierEnvelope;
    assert.equal(legacyEnvelope?.space, "the_nether");
    assert.deepEqual(legacyEnvelope?.origin, [8, 68, 8]);
    assert.equal(legacyEnvelope?.totalHorizontalSectors, 2);
    assert.equal(legacyEnvelope?.bearings[0]?.octant, "-Z");
    assert.equal(legacyEnvelope?.bearings[0]?.maxRadiusM, 208);
  });

  it("self-heals isolated cross-space origin outliers while preserving legitimate connected or sparse origins", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly spaces: Record<string, string[]>;
      readonly spaceOrigins?: Record<string, readonly [number, number, number]>;
      readonly visitedPositions?: Record<string, ReadonlyArray<readonly [number, number, number]>>;
      readonly observePosition: readonly [number, number, number];
      readonly expectedOrigin: readonly [number, number, number];
      readonly expectedSectorCount: number;
      readonly expectPrunedSector?: string;
    }> = [
      {
        label: "polluted cross-space lone origin sector heals to earliest connected cluster sector",
        spaces: {
          the_nether: ["-9,9,6", "-1,4,1", "-1,4,2", "0,4,0", "-2,4,1", "-1,4,-5"],
        },
        spaceOrigins: { the_nether: [-131, 72, 111] },
        visitedPositions: { the_nether: [[-107, 38, -197]] },
        observePosition: [-8, 36, 24],
        expectedOrigin: [-8, 36, 24],
        expectedSectorCount: 5,
        expectPrunedSector: "-9,9,6",
      },
      {
        label: "polluted lone origin prefers exact visited position inside replacement sector and prunes outlier positions",
        spaces: {
          the_nether: ["-9,9,6", "-1,4,1", "-1,4,2", "0,4,0"],
        },
        spaceOrigins: { the_nether: [-131, 72, 111] },
        visitedPositions: { the_nether: [[-131, 72, 111], [-11, 34, 28], [-10, 34, 40]] },
        observePosition: [-10, 34, 40],
        expectedOrigin: [-11, 34, 28],
        expectedSectorCount: 3,
        expectPrunedSector: "-9,9,6",
      },
      {
        label: "connected origin with adjacent neighbor is preserved even with a distant teleported cluster",
        spaces: {
          the_nether: ["0,4,0", "1,4,0", "12,4,0", "13,4,0"],
        },
        spaceOrigins: { the_nether: [4, 34, 4] },
        observePosition: [4, 34, 4],
        expectedOrigin: [4, 34, 4],
        expectedSectorCount: 4,
      },
      {
        label: "sparse isolated jump sectors without a connected cluster keep original origin",
        spaces: {
          the_nether: ["0,4,0", "5,4,0", "-4,4,0"],
        },
        spaceOrigins: { the_nether: [2, 34, 2] },
        observePosition: [2, 34, 2],
        expectedOrigin: [2, 34, 2],
        expectedSectorCount: 3,
      },
    ];

    const stage = workspace({ workspaceId: "heal-stage", goalKind: "exploration" });
    for (const row of cases) {
      const parsed = parseExplorationLedgerFile({
        formatVersion: 1,
        updatedAt: 5_000,
        spaces: row.spaces,
        ...(row.spaceOrigins ? { spaceOrigins: row.spaceOrigins } : {}),
        ...(row.visitedPositions ? { visitedPositions: row.visitedPositions } : {}),
      });
      const tracker = createGoalProgressTracker({ sessionKey: `heal-${row.label}`, ...parsed });
      tracker.observeWorld({ workspace: stage, currentSpace: "the_nether", currentPosition: row.observePosition, at: 6_000 });
      const envelope = tracker.runtimeFacts(6_000)?.spaceFrontierEnvelope;
      const exported = tracker.exportExplorationLedger(6_000);
      assert.deepEqual(exported.spaceOrigins?.the_nether, row.expectedOrigin, row.label);
      assert.deepEqual(envelope?.origin, row.expectedOrigin, row.label);
      assert.equal(exported.spaces.the_nether?.length, row.expectedSectorCount, row.label);
      if (row.expectPrunedSector !== undefined) {
        assert.ok(!exported.spaces.the_nether?.includes(row.expectPrunedSector), `${row.label}: expected ${row.expectPrunedSector} pruned`);
        assert.ok(
          !(exported.visitedPositions?.the_nether ?? []).some(p => p[0] === -131 && p[2] === 111),
          `${row.label}: expected outlier visitedPosition pruned`,
        );
      }
    }
  });

  it("interpolates intermediate 16m horizontal sectors for walked steps while rejecting high-speed teleports and offline gaps", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly start: readonly [number, number, number];
      readonly end: readonly [number, number, number];
      readonly elapsedMs: number;
      readonly offline?: boolean;
      readonly expectedMinSectors: number;
      readonly expectedMaxSectors: number;
    }> = [
      {
        label: "150m walked step in 30s (5 m/s) records traversed horizontal sectors",
        start: [0, 64, 0],
        end: [150, 64, 0],
        elapsedMs: 30_000,
        expectedMinSectors: 9,
        expectedMaxSectors: 11,
      },
      {
        label: "150m instant teleport in 1s (150 m/s) records only start and end sectors",
        start: [0, 64, 0],
        end: [150, 64, 0],
        elapsedMs: 1_000,
        expectedMinSectors: 2,
        expectedMaxSectors: 2,
      },
      {
        label: "150m displacement across an offline gap is not interpolated",
        start: [0, 64, 0],
        end: [150, 64, 0],
        elapsedMs: 60_000,
        offline: true,
        expectedMinSectors: 2,
        expectedMaxSectors: 2,
      },
    ];
    for (const tc of cases) {
      const tracker = createGoalProgressTracker({ sessionKey: `interp-${tc.label}` });
      const stage = stageOf("explore-leg");
      tracker.observeWorld({ workspace: stage, currentSpace: "overworld", currentPosition: tc.start, at: 10_000 });
      const offlineIntervals = tc.offline ? [{ from: 15_000, to: 25_000 }] : undefined;
      tracker.observeWorld({
        workspace: stage,
        currentSpace: "overworld",
        currentPosition: tc.end,
        at: 10_000 + tc.elapsedMs,
        ...(offlineIntervals ? { offlineIntervals } : {}),
      });
      const routeFacts = tracker.runtimeFacts(10_000 + tc.elapsedMs, offlineIntervals)?.stageRouteFacts;
      const sectors = routeFacts?.unvisitedHorizontalSectors ?? routeFacts?.unvisitedSectors ?? 0;
      assert.ok(
        sectors >= tc.expectedMinSectors && sectors <= tc.expectedMaxSectors,
        `${tc.label}: expected ${tc.expectedMinSectors}..${tc.expectedMaxSectors} sectors, got ${sectors}`,
      );
    }
  });

  it("defers routine duration-channel macro_retrospective and suppresses stage_stalled during active frontier expansion while preserving urgent triggers and stationary stalls", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly mode: "expanding" | "circling_visited" | "expanding_with_setback" | "expanding_then_stalled";
      readonly expectRetrospective: boolean;
      readonly expectStageStalled: boolean;
    }> = [
      {
        label: "active frontier expansion defers routine duration retrospective",
        mode: "expanding",
        expectRetrospective: false,
        expectStageStalled: false,
      },
      {
        label: "circling already-visited sectors still triggers stage_stalled retrospective",
        mode: "circling_visited",
        expectRetrospective: true,
        expectStageStalled: true,
      },
      {
        label: "fresh setback during expansion still fires retrospective immediately",
        mode: "expanding_with_setback",
        expectRetrospective: true,
        expectStageStalled: true,
      },
      {
        label: "stopping expansion for >5m and >6 runs restores stage_stalled retrospective",
        mode: "expanding_then_stalled",
        expectRetrospective: true,
        expectStageStalled: true,
      },
    ];

    for (const tc of cases) {
      const tracker = createGoalProgressTracker({ sessionKey: `macro-frontier-${tc.mode}` });
      const stage = stageOf(`exp-${tc.mode}`, "general");
      // Pre-seed visited sectors for circling_visited mode in an earlier stage.
      if (tc.mode === "circling_visited") {
        const prior = stageOf("prior-visit", "general");
        for (let step = 0; step <= 25; step++) {
          tracker.observeWorld({
            workspace: prior,
            parentProject: project,
            currentSpace: "overworld",
            currentPosition: [step * 20, 64, 0],
            at: step * 5_000,
          });
        }
      }
      const baseTime = 200_000;
      tracker.observeWorld({
        workspace: stage,
        parentProject: project,
        currentSpace: "overworld",
        currentPosition: [0, 64, 0],
        at: baseTime,
      });

      const totalRuns = tc.mode === "expanding_then_stalled" ? 28 : 20;
      for (let run = 1; run <= totalRuns; run++) {
        const at = baseTime + run * 140_000;
        const shouldMoveOutward =
          tc.mode === "expanding" ||
          tc.mode === "expanding_with_setback" ||
          (tc.mode === "expanding_then_stalled" && run <= 18);
        const pos: readonly [number, number, number] = shouldMoveOutward
          ? [run * 24, 64, 0]
          : tc.mode === "circling_visited"
            ? [(run % 4) * 20, 64, 0]
            : [18 * 24, 64, 0];
        if (tc.mode === "expanding_with_setback" && run === 20) {
          tracker.recordSetback();
        }
        tracker.recordRun({
          workspace: stage,
          parentProject: project,
          currentSpace: "overworld",
          currentPosition: pos,
          at,
          hasToolCalls: true,
        });
      }

      const endAt = baseTime + totalRuns * 140_000;
      const snap = tracker.snapshot(endAt);
      const retro = tracker.peekMacroRetrospective(endAt);
      assert.equal(
        retro !== undefined,
        tc.expectRetrospective,
        `${tc.label}: retrospective presence (activelyExpandingFrontier=${String(snap?.activelyExpandingFrontier)})`,
      );
      assert.equal(
        retro?.triggerReasons.includes("stage_stalled") ?? false,
        tc.expectStageStalled,
        `${tc.label}: stage_stalled presence`,
      );
    }

    // Run-window expiration (>6 runs without new horizontal sectors) also ends active expansion within 5m.
    const runWindowTracker = createGoalProgressTracker({ sessionKey: "frontier-run-window" });
    const runStage = stageOf("exp-run-window", "general");
    runWindowTracker.observeWorld({
      workspace: runStage,
      parentProject: project,
      currentSpace: "overworld",
      currentPosition: [0, 64, 0],
      at: 0,
    });
    runWindowTracker.recordRun({
      workspace: runStage,
      parentProject: project,
      currentSpace: "overworld",
      currentPosition: [24, 64, 0],
      at: 10_000,
      hasToolCalls: true,
    });
    assert.equal(runWindowTracker.snapshot(10_000)?.activelyExpandingFrontier, true);
    for (let i = 1; i <= 7; i++) {
      runWindowTracker.recordRun({
        workspace: runStage,
        parentProject: project,
        currentSpace: "overworld",
        currentPosition: [24, 64, 0],
        at: 10_000 + i * 5_000,
        hasToolCalls: true,
      });
    }
    assert.equal(
      runWindowTracker.snapshot(45_000)?.activelyExpandingFrontier,
      undefined,
      "7 runs without new horizontal sectors expires activelyExpandingFrontier even within 5m",
    );

    // Movement action classification helper matches movement verbs and rejects non-movement verbs.
    for (const [action, expected] of [
      ["move.explore_toward", true],
      ["move.travel_to", true],
      ["grid.move_step", true],
      ["item.craft", false],
      ["world.observe", false],
    ] as const) {
      assert.equal(isMovementAction(action), expected, action);
    }
  });

  it("tracks standalone stages without a parent project, seeds persisted online expenditure once, and transitions cleanly to a real project", () => {
    const MINUTE = 60_000;
    const standaloneStage = (id: string, goalKind: WorkingContext["goalKind"] = "gathering", lastProgressAt = 0): WorkingContext =>
      workspace({
        workspaceId: id,
        horizon: "stage",
        goalKind,
        parentWorkspaceId: undefined,
        lastProgressAt,
      });

    // 1. Standalone stages trigger duration-channel and stage-count retrospectives, and round-trip cleanly.
    const tracker = createGoalProgressTracker({ sessionKey: "standalone-duration" });
    const stage1 = standaloneStage("ws_solo_1", "gathering", 0);
    tracker.observeWorld({ workspace: stage1, parentProject: null, at: 0 });
    assert.equal(tracker.readApproachLedger(0)?.projectWorkspaceId, STANDALONE_APPROACH_SCOPE_ID);
    assert.equal(tracker.peekMacroRetrospective(0), undefined);
    tracker.recordSetback();
    tracker.recordSetback();
    tracker.recordRun({ workspace: stage1, parentProject: null, at: 45 * MINUTE, hasToolCalls: true });
    assert.deepEqual(tracker.peekMacroRetrospective(45 * MINUTE)?.triggerReasons, ["repeated_setbacks"]);
    const saved = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(45 * MINUTE)));
    const restored = createGoalProgressTracker({ sessionKey: "standalone-restored", ...parseExplorationLedgerFile(saved) });
    assert.equal(restored.readApproachLedger(45 * MINUTE)?.projectWorkspaceId, STANDALONE_APPROACH_SCOPE_ID);
    assert.deepEqual(restored.peekMacroRetrospective(45 * MINUTE)?.triggerReasons, ["repeated_setbacks"]);
    const consumed = tracker.consumeMacroRetrospective(45 * MINUTE);
    assert.ok(consumed);
    assert.equal(tracker.peekMacroRetrospective(45 * MINUTE), undefined);

    // Closing standalone stages keeps the standalone ledger and triggers stage-count retrospective at 3 closed stages.
    const multi = createGoalProgressTracker({ sessionKey: "standalone-multi" });
    for (const [idx, at] of [0, 10, 20].entries()) {
      const s = standaloneStage(`ws_s${idx + 1}`, "gathering", at);
      multi.observeWorld({ workspace: s, parentProject: null, at });
      if (idx < 2) multi.recordSetback();
      multi.observeWorld({
        workspace: null,
        previousWorkspace: { ...s, lifecycle: "closed", updatedAt: at + 5 },
        parentProject: null,
        at: at + 5,
      });
    }
    assert.equal(multi.readApproachLedger(30)?.closedStagesWithoutMilestone, 3);
    assert.deepEqual(multi.peekMacroRetrospective(30)?.triggerReasons, ["repeated_setbacks"]);

    // 2. Restoring a pre-fix persisted standalone activeStage seeds already-observed online time (minus offline gaps) once.
    const upgradeCheckpoints: Array<{ reworkMs: number; commuteM: number; movementMs: number; durationGate: boolean }> = [];
    const upgraded = createGoalProgressTracker({
      sessionKey: "standalone-upgrade",
      onMacroRetrospectiveCheckpoint: (ctx) => {
        upgradeCheckpoints.push({
          reworkMs: ctx.approachLedger.reworkAndUpkeepOnlineMs,
          commuteM: ctx.approachLedger.totalKnownCommuteM,
          movementMs: ctx.approachLedger.totalMovementOnlineMs,
          durationGate: ctx.durationGate,
        });
      },
      initialActiveStage: {
        workspaceId: "ws_legacy_solo",
        horizon: "stage",
        startedAt: 0,
        spaceStartedAt: 0,
        runs: 100,
        movementExecutions: 50,
        movementOnlineMs: 50 * MINUTE,
        latestSpace: "overworld",
        routes: {
          overworld: {
            origin: [0, 64, 0],
            last: [10, 64, 0],
            cumulativePathM: 2_500,
            knownCommuteM: 1_800,
            unvisitedPathM: 700,
            unvisitedSpanM: 60,
            netDisplacementM: 10,
            maxFrontierRadiusM: 80,
            furthestPosition: [80, 64, 0],
            lastSector: "0,4,0",
            revisitedSectors: 10,
            sectorEntries: [["0,4,0", 10]],
            unvisitedSectors: [],
            priorVisitedSectors: ["0,4,0"],
          },
        },
      },
    });
    const legacyWs = standaloneStage("ws_legacy_solo", "gathering", 0);
    const offlineIntervals = [{ from: 10 * MINUTE, to: 30 * MINUTE }];
    upgraded.observeWorld({ workspace: legacyWs, parentProject: null, at: 70 * MINUTE, offlineIntervals });
    upgraded.recordRun({ workspace: legacyWs, parentProject: null, at: 70 * MINUTE, hasToolCalls: true, offlineIntervals });
    const seeded = upgraded.readApproachLedger(70 * MINUTE, offlineIntervals)!;
    assert.equal(seeded.projectWorkspaceId, STANDALONE_APPROACH_SCOPE_ID);
    assert.equal(seeded.totalOnlineMs, 50 * MINUTE, "70m elapsed minus 20m offline gap = 50m online");
    assert.equal(seeded.totalMovementOnlineMs, 50 * MINUTE);
    assert.equal(seeded.totalKnownCommuteM, 1_800);
    assert.equal(upgraded.peekMacroRetrospective(70 * MINUTE, offlineIntervals), undefined, "bare core tracker never fires adapter domain reasons");
    assert.deepEqual(upgradeCheckpoints.at(-1), {
      reworkMs: 50 * MINUTE,
      commuteM: 1_800,
      movementMs: 50 * MINUTE,
      durationGate: true,
    });

    // 3. Transitions: standalone -> real project -> explicit parentProject:null back to standalone -> foreign parent clears.
    const realProject = workspace({
      workspaceId: "ws_proj_real",
      horizon: "project",
      milestones: [{ id: "m1", title: "Milestone 1", status: "active", updatedAt: 0 }],
    });
    upgraded.observeWorld({ workspace: realProject, at: 75 * MINUTE });
    assert.equal(upgraded.readApproachLedger(75 * MINUTE)?.projectWorkspaceId, "ws_proj_real");
    assert.equal(upgraded.peekMacroRetrospective(75 * MINUTE), undefined);

    upgraded.observeWorld({ workspace: standaloneStage("ws_after_proj"), parentProject: null, at: 80 * MINUTE });
    assert.equal(upgraded.readApproachLedger(80 * MINUTE)?.projectWorkspaceId, STANDALONE_APPROACH_SCOPE_ID);

    upgraded.observeWorld({
      workspace: { ...standaloneStage("ws_foreign"), parentWorkspaceId: "ws_other_project" },
      at: 85 * MINUTE,
    });
    assert.equal(upgraded.readApproachLedger(85 * MINUTE), undefined, "foreign unread parent must not inherit standalone scope");
  });

  it("tracks setbacksBySpace and bounded recentSetbacks across spaces and persists them across restart", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "setbacks-space" });
    const project = workspace({
      workspaceId: "ws_proj",
      horizon: "project",
      milestones: [{ id: "m1", title: "Reach target zone", status: "active", updatedAt: 0 }],
    });
    const stage = workspace({
      workspaceId: "ws_stage",
      horizon: "stage",
      parentWorkspaceId: "ws_proj",
      parentMilestoneId: "m1",
      goalKind: "exploration",
    });
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 1_000, currentSpace: "overworld" });
    tracker.recordSetback({ summary: "slain near hub #1" });
    tracker.recordSetback({ summary: "slain near hub #2" });
    tracker.recordSetback({ summary: "slain near hub #3" });
    tracker.observeWorld({ workspace: stage, parentProject: project, at: 2_000, currentSpace: "the_nether" });
    tracker.recordSetback({ summary: "lava pocket" });
    tracker.recordSetback({ space: "overworld", summary: "ambush on return" });
    tracker.recordSetback({ space: "overworld", summary: "second ambush" });

    const ledger = tracker.readApproachLedger(3_000)!;
    assert.equal(ledger.setbackCount, 6);
    assert.deepEqual(ledger.setbacksBySpace, { overworld: 5, the_nether: 1 });
    assert.deepEqual(ledger.recentSetbacks, [
      "[overworld] slain near hub #2",
      "[overworld] slain near hub #3",
      "[the_nether] lava pocket",
      "[overworld] ambush on return",
      "[overworld] second ambush",
    ]);

    const exported = tracker.exportExplorationLedger(3_000);
    const parsed = parseExplorationLedgerFile(JSON.parse(JSON.stringify(exported)));
    assert.ok(parsed);
    const restored = createGoalProgressTracker({ sessionKey: "setbacks-space", ...parsed });
    assert.deepEqual(restored.readApproachLedger(3_000)?.setbacksBySpace, { overworld: 5, the_nether: 1 });
    assert.deepEqual(restored.readApproachLedger(3_000)?.recentSetbacks, ledger.recentSetbacks);
  });

  it("re-anchors ledger tracking when an empty pre-inventory sample precedes carried holdings", () => {
    const project = workspace({
      workspaceId: "ws_proj_ledger",
      horizon: "project",
      milestones: [{ id: "m1", title: "Advance", status: "active", updatedAt: 0 }],
    });
    const stage = workspace({
      workspaceId: "ws_stage_ledger",
      horizon: "stage",
      parentWorkspaceId: "ws_proj_ledger",
      parentMilestoneId: "m1",
      goalKind: "exploration",
    });
    const tracker = createGoalProgressTracker({ sessionKey: "empty-first-ledger" });
    const offlineIntervals = [{ from: 500, to: 1_000 }];

    // Run 1 after resume: storageComplete=true, but carried inventory is still stale/omitted.
    tracker.recordRun({
      at: 2_000,
      workspace: stage,
      parentProject: project,
      hasToolCalls: true,
      currentSpace: "overworld",
      currentPosition: [0, 64, 0],
      worldLedger: { storageComplete: true },
      offlineIntervals,
    });
    // Run 2: fresh carried holdings arrive -> establishes baseline without fabricating prior loss.
    tracker.recordRun({
      at: 3_000,
      workspace: stage,
      parentProject: project,
      hasToolCalls: true,
      currentSpace: "overworld",
      currentPosition: [2, 64, 0],
      worldLedger: {
        storageComplete: true,
        carriedCounts: new Map([["cobblestone", 100], ["stone_pickaxe", 2]]),
        carriedDurability: new Map([["stone_pickaxe", { remaining: 200, maximum: 262, stacks: 2 }]]),
      },
      offlineIntervals,
    });
    // Run 3: consumes cobblestone and wears + breaks one stone_pickaxe.
    tracker.recordRun({
      at: 13_000,
      workspace: stage,
      parentProject: project,
      hasToolCalls: true,
      currentSpace: "overworld",
      currentPosition: [6, 64, 0],
      worldLedger: {
        storageComplete: true,
        carriedCounts: new Map([["cobblestone", 80], ["stone_pickaxe", 1]]),
        carriedDurability: new Map([["stone_pickaxe", { remaining: 110, maximum: 131, stacks: 1 }]]),
      },
      offlineIntervals,
    });

    const facts = tracker.runtimeFacts(13_000, offlineIntervals);
    assert.deepEqual(
      facts?.sessionBurnRates?.map((e) => [e.resource, e.kind, e.consumed]),
      [
        ["stone_pickaxe", "durability", 90],
        ["cobblestone", "count", 20],
        ["stone_pickaxe", "count", 1],
      ],
      "burn rates must not deadlock after an empty post-resume ledger sample"
    );
    assert.deepEqual(
      facts?.explorationDrainRates?.map((e) => [e.resource, e.kind, e.consumed]),
      [
        ["stone_pickaxe", "durability", 90],
        ["cobblestone", "count", 20],
        ["stone_pickaxe", "count", 1],
      ],
      "exploration drain must record losses after an empty post-resume ledger sample"
    );
    assert.deepEqual(
      tracker.readApproachLedger(13_000, offlineIntervals)?.topLosses.map((e) => [e.resource, e.kind, e.totalConsumed]),
      [
        ["stone_pickaxe", "durability", 90],
        ["cobblestone", "count", 20],
        ["stone_pickaxe", "count", 1],
      ],
      "approach ledger must record losses after an empty post-resume ledger sample"
    );

    // Mid-session unmeasured gap (no carried holdings) must fail closed and re-anchor cleanly.
    tracker.recordRun({
      at: 15_000,
      workspace: stage,
      parentProject: project,
      hasToolCalls: true,
      currentSpace: "overworld",
      currentPosition: [8, 64, 0],
      worldLedger: { storageComplete: true },
      offlineIntervals,
    });
    tracker.recordRun({
      at: 16_000,
      workspace: stage,
      parentProject: project,
      hasToolCalls: true,
      currentSpace: "overworld",
      currentPosition: [10, 64, 0],
      worldLedger: {
        storageComplete: true,
        carriedCounts: new Map([["cobblestone", 60], ["stone_pickaxe", 1]]),
        carriedDurability: new Map([["stone_pickaxe", { remaining: 100, maximum: 131, stacks: 1 }]]),
      },
      offlineIntervals,
    });
    // The 20 cobblestone lost during the unmeasured gap must NOT be fabricated.
    const afterGap = tracker.runtimeFacts(16_000, offlineIntervals)?.sessionBurnRates;
    assert.equal(afterGap?.find((e) => e.resource === "cobblestone" && e.kind === "count")?.consumed, 20);
    // Next measured loss after re-anchoring IS recorded.
    tracker.recordRun({
      at: 26_000,
      workspace: stage,
      parentProject: project,
      hasToolCalls: true,
      currentSpace: "overworld",
      currentPosition: [12, 64, 0],
      worldLedger: {
        storageComplete: true,
        carriedCounts: new Map([["cobblestone", 55], ["stone_pickaxe", 1]]),
        carriedDurability: new Map([["stone_pickaxe", { remaining: 95, maximum: 131, stacks: 1 }]]),
      },
      offlineIntervals,
    });
    const afterRecovery = tracker.runtimeFacts(26_000, offlineIntervals)?.sessionBurnRates;
    assert.equal(afterRecovery?.find((e) => e.resource === "cobblestone" && e.kind === "count")?.consumed, 25);
    assert.equal(afterRecovery?.find((e) => e.resource === "stone_pickaxe" && e.kind === "durability")?.consumed, 95);
  });

  it("arms one-shot post-setback deliberate escalation without disturbing stagnation cooldown and tracks stage setbacks until progress or switch", () => {
    const tracker = createGoalProgressTracker({
      sessionKey: "setback-escalation",
      stagnationRunsThreshold: 3,
      escalationCooldownRuns: 10,
    });
    const project = workspace({
      workspaceId: "ws_proj",
      horizon: "project",
      goal: "Long-term expedition",
      checklist: undefined,
      milestones: [{ id: "m1", title: "Secure route", status: "pending", updatedAt: 0 }],
    });
    const stage1 = workspace({
      workspaceId: "ws_stage_1",
      horizon: "stage",
      parentWorkspaceId: "ws_proj",
      parentMilestoneId: "m1",
      goalKind: "exploration",
      checklist: [{ id: "c1", text: "Scout dark chamber", status: "active", updatedAt: 10 }],
    });
    const stage2 = workspace({
      workspaceId: "ws_stage_2",
      horizon: "stage",
      parentWorkspaceId: "ws_proj",
      parentMilestoneId: "m1",
      goalKind: "exploration",
      checklist: [{ id: "c2", text: "Prepare torches", status: "active", updatedAt: 20 }],
    });

    // Initial run on stage 1 has no setbacks and no pending escalation.
    tracker.recordRun({ at: 1_000, workspace: stage1, parentProject: project, currentSpace: "overworld", hasToolCalls: true });
    assert.equal(tracker.consumeEscalation(), false, "no escalation before setback");
    assert.equal(tracker.snapshot(1_000)?.setbacksSinceProgress, undefined);

    // Severe setback arms one-shot escalation and exposes stage setback fact.
    tracker.recordSetback({ summary: "slain at (12,41,-8) light=0/15 (block=0, sky=0)" });
    assert.equal(tracker.snapshot(1_500)?.setbacksSinceProgress, 1);
    assert.equal(
      tracker.snapshot(1_500)?.lastSetbackSummary,
      "[overworld] slain at (12,41,-8) light=0/15 (block=0, sky=0)"
    );
    assert.equal(tracker.runtimeFacts(1_500)?.setbacksSinceProgress, 1);
    assert.equal(
      tracker.runtimeFacts(1_500)?.lastSetbackSummary,
      "[overworld] slain at (12,41,-8) light=0/15 (block=0, sky=0)"
    );

    // Recovery turn (e.g. respawn) with no checklist progress keeps escalation armed.
    tracker.recordRun({ at: 2_000, workspace: stage1, parentProject: project, currentSpace: "overworld", hasToolCalls: true });
    assert.equal(tracker.consumeEscalation(), true, "consumes post-setback escalation once");
    assert.equal(tracker.consumeEscalation(), false, "one-shot escalation clears immediately");

    // Consuming setback escalation must NOT reset stagnation cooldown (run 3 hits stagnationThreshold=3).
    tracker.recordRun({ at: 3_000, workspace: stage1, parentProject: project, currentSpace: "overworld", hasToolCalls: true });
    assert.equal(tracker.consumeEscalation(), true, "stagnation escalation still fires on schedule");

    // Second setback without summary increments count and preserves prior non-empty summary.
    tracker.recordSetback({ summary: "   " });
    assert.equal(tracker.snapshot(3_500)?.setbacksSinceProgress, 2);
    assert.equal(
      tracker.snapshot(3_500)?.lastSetbackSummary,
      "[overworld] slain at (12,41,-8) light=0/15 (block=0, sky=0)"
    );
    assert.equal(tracker.consumeEscalation(), true, "second setback re-arms escalation");

    // Checklist progress clears stage setback count and summary.
    const progressedStage1: WorkingContext = {
      ...stage1,
      revision: 2,
      lastProgressAt: 4_000,
      checklist: [{ id: "c1", text: "Scout dark chamber", status: "done", updatedAt: 4_000 }],
    };
    tracker.recordRun({ at: 4_000, workspace: progressedStage1, parentProject: project, currentSpace: "overworld", hasToolCalls: true });
    assert.equal(tracker.snapshot(4_000)?.setbacksSinceProgress, undefined);
    assert.equal(tracker.runtimeFacts(4_000)?.setbacksSinceProgress, undefined);

    // Mid-run stage visit setback survives that stage's first recordRun, then clears on stage switch.
    tracker.observeWorld({ at: 5_000, workspace: stage2, parentProject: project, currentSpace: "overworld" });
    tracker.recordSetback({ space: "the_nether", summary: "ambush at tunnel" });
    assert.equal(tracker.runtimeFacts(5_000)?.setbacksSinceProgress, 1);
    assert.equal(tracker.runtimeFacts(5_000)?.lastSetbackSummary, "[the_nether] ambush at tunnel");
    tracker.recordRun({ at: 5_500, workspace: stage2, parentProject: project, currentSpace: "the_nether", hasToolCalls: true });
    assert.equal(tracker.snapshot(5_500)?.setbacksSinceProgress, 1, "preserved across first recordRun of observed stage");
    tracker.recordRun({ at: 6_000, workspace: stage1, parentProject: project, currentSpace: "overworld", hasToolCalls: true });
    assert.equal(tracker.snapshot(6_000)?.setbacksSinceProgress, undefined, "cleared after switching to a different stage");

    // Setback on project workspace still arms escalation without polluting stage setback counters; reset clears it.
    assert.equal(tracker.consumeEscalation(), true);
    tracker.recordRun({ at: 7_000, workspace: project, currentSpace: "overworld", hasToolCalls: false });
    assert.equal(tracker.consumeEscalation(), true, "project workspace planning escalation");
    tracker.recordSetback({ summary: "fatal drop while planning" });
    assert.equal(tracker.runtimeFacts(7_000)?.setbacksSinceProgress, undefined);
    tracker.reset();
    assert.equal(tracker.consumeEscalation(), false, "reset clears pending setback escalation");
  });

  it("retires historical setbacks after a retrospective, shields committed/progressing/vertical stages, and restricts low_verified_runway to stage boundaries", () => {
    const MINUTE = 60_000;
    const projectWith = (approachId: string): WorkingContext => workspace({
      workspaceId: "ws_proj_shield",
      horizon: "project",
      approach: { id: approachId, summary: `Plan ${approachId}`, targetMilestoneId: "m1", declaredAt: 0 },
      milestones: [
        { id: "m1", title: "Primary goal", status: "active", updatedAt: 0 },
        { id: "m2", title: "Follow-up goal", status: "pending", updatedAt: 0 },
      ],
    });
    const stageWith = (
      id: string,
      goalKind: WorkingContext["goalKind"] = "exploration",
      done = false,
      lastProgressAt = 0,
    ): WorkingContext => workspace({
      workspaceId: id,
      horizon: "stage",
      parentWorkspaceId: "ws_proj_shield",
      parentMilestoneId: "m1",
      goalKind,
      createdAt: 0,
      lastProgressAt,
      checklist: [
        { id: "c1", text: "Step 1", status: done ? "done" : "active", updatedAt: lastProgressAt },
        { id: "c2", text: "Step 2", status: "pending", updatedAt: 0 },
      ],
    });

    // 1. Historical setbacks must not re-fire repeated_setbacks on subsequent cooldowns (including legacy checkpoints);
    // only 2+ fresh setbacks re-arm repeated_setbacks.
    const setbackCases: ReadonlyArray<{
      readonly label: string;
      readonly freshSetbacks: number;
      readonly legacyStripBaseline: boolean;
      readonly expectRepeatedSetbacks: boolean;
    }> = [
      { label: "zero fresh setbacks after consumed retro stays silent on repeated_setbacks", freshSetbacks: 0, legacyStripBaseline: false, expectRepeatedSetbacks: false },
      { label: "one fresh setback stays below repeated_setbacks threshold", freshSetbacks: 1, legacyStripBaseline: false, expectRepeatedSetbacks: false },
      { label: "two fresh setbacks re-arm repeated_setbacks", freshSetbacks: 2, legacyStripBaseline: false, expectRepeatedSetbacks: true },
      { label: "legacy checkpoint with prior retro retires historical setbacks on reload", freshSetbacks: 0, legacyStripBaseline: true, expectRepeatedSetbacks: false },
    ];
    for (const tc of setbackCases) {
      let tracker = createGoalProgressTracker({ sessionKey: `hist-setback-${tc.label}` });
      const s1 = stageWith("s1", "gathering");
      tracker.observeWorld({ workspace: s1, parentProject: projectWith("app_1"), at: 0 });
      tracker.recordSetback({ summary: "hit 1" });
      tracker.recordSetback({ summary: "hit 2" });
      tracker.recordSetback({ summary: "hit 3" });
      tracker.recordRun({ workspace: s1, parentProject: projectWith("app_1"), at: 45 * MINUTE, hasToolCalls: true });
      const first = tracker.consumeMacroRetrospective(45 * MINUTE);
      assert.ok(first?.triggerReasons.includes("repeated_setbacks"), `${tc.label}: initial retro includes repeated_setbacks`);

      const exported = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(45 * MINUTE)));
      if (tc.legacyStripBaseline) {
        delete exported.approachLedger.setbacksAtLastRetrospective;
      }
      const checkpoints: Array<{ stageCountGate: boolean; durationGate: boolean }> = [];
      tracker = createGoalProgressTracker({
        sessionKey: `hist-setback-resumed-${tc.label}`,
        ...parseExplorationLedgerFile(exported),
        onMacroRetrospectiveCheckpoint: (ctx) => {
          checkpoints.push({ stageCountGate: ctx.stageCountGate, durationGate: ctx.durationGate });
        },
      });
      const s2 = stageWith("s2", "gathering");
      tracker.observeWorld({ workspace: s2, parentProject: projectWith("app_1"), at: 45 * MINUTE });
      for (let i = 0; i < tc.freshSetbacks; i++) {
        tracker.recordSetback({ summary: `fresh ${i + 1}` });
      }
      tracker.recordRun({ workspace: s2, parentProject: projectWith("app_1"), at: 90 * MINUTE, hasToolCalls: true });
      assert.equal(checkpoints.length > 0 && checkpoints.at(-1)?.durationGate === true, true, `${tc.label}: duration checkpoint opened`);
      const second = tracker.peekMacroRetrospective(90 * MINUTE);
      assert.equal(
        second?.triggerReasons.includes("repeated_setbacks") ?? false,
        tc.expectRepeatedSetbacks,
        `${tc.label}: triggerReasons=${JSON.stringify(second?.triggerReasons)}`
      );
    }

    // 2. Commitment shield protects fresh open stages, recent checklist progress, and vertical shaft descent
    // from mid-stage duration interruptions (both built-ins and checkpoint hooks), while allowing stage closure.
    const shieldCases: ReadonlyArray<{
      readonly label: string;
      readonly scenario: "fresh_stage" | "recent_checklist" | "vertical_shaft" | "closed_stage_boundary";
      readonly expectRetrospective: boolean;
    }> = [
      { label: "fresh open stage (<15m) shielded from duration interruption", scenario: "fresh_stage", expectRetrospective: false },
      { label: "recent checklist progress (<10m) shields open stage from duration interruption", scenario: "recent_checklist", expectRetrospective: false },
      { label: "active vertical shaft descent shields open stage even at 46m without horizontal movement", scenario: "vertical_shaft", expectRetrospective: false },
      { label: "closing the stage ends shield so retrospective fires cleanly at stage boundary", scenario: "closed_stage_boundary", expectRetrospective: true },
    ];
    for (const tc of shieldCases) {
      let checkpointHits = 0;
      const tracker = createGoalProgressTracker({
        sessionKey: `shield-${tc.scenario}`,
        onMacroRetrospectiveCheckpoint: () => {
          checkpointHits += 1;
        },
      });
      const proj = projectWith("app_1");
      if (tc.scenario === "fresh_stage" || tc.scenario === "closed_stage_boundary") {
        // Accumulate 40m of prior gathering work in stage 1, then open stage 2 at t=40m.
        const s1 = stageWith("s1", "gathering");
        tracker.observeWorld({ workspace: s1, parentProject: proj, at: 0 });
        tracker.observeWorld({ workspace: null, previousWorkspace: { ...s1, lifecycle: "closed" }, parentProject: proj, at: 40 * MINUTE });
        const s2 = stageWith("s2", "gathering");
        tracker.observeWorld({ workspace: s2, parentProject: proj, at: 40 * MINUTE });
        if (tc.scenario === "fresh_stage") {
          tracker.recordRun({ workspace: s2, parentProject: proj, at: 46 * MINUTE, hasToolCalls: true });
          assert.equal(checkpointHits, 0, `${tc.label}: commitment shield suppresses checkpoint hook`);
        } else {
          tracker.recordRun({ workspace: null, previousWorkspace: { ...s2, lifecycle: "closed" }, parentProject: proj, at: 46 * MINUTE, hasToolCalls: true });
          assert.equal(checkpointHits > 0, true, `${tc.label}: closing stage opens checkpoint hook`);
        }
      } else if (tc.scenario === "recent_checklist") {
        const s1 = stageWith("s1", "gathering", false, 0);
        tracker.recordRun({ workspace: s1, parentProject: proj, at: 0, hasToolCalls: true });
        const s1Done = stageWith("s1", "gathering", true, 40 * MINUTE);
        tracker.recordRun({ workspace: s1Done, parentProject: proj, at: 40 * MINUTE, hasToolCalls: true });
        tracker.recordRun({ workspace: s1Done, parentProject: proj, at: 46 * MINUTE, hasToolCalls: true });
        assert.equal(checkpointHits, 0, `${tc.label}: recent checklist shields checkpoint hook`);
        // After 10m without further progress, shield expires and duration checkpoint opens.
        tracker.recordRun({ workspace: s1Done, parentProject: proj, at: 51 * MINUTE, hasToolCalls: true });
        assert.equal(checkpointHits > 0, true, `${tc.label}: checkpoint opens after grace expires`);
      } else {
        const shaft = stageWith("shaft", "gathering");
        tracker.observeWorld({ workspace: shaft, parentProject: proj, currentSpace: "overworld", currentPosition: [0, 64, 0], at: 0 });
        // Pre-visit the surface horizontal sector in an earlier coordinate observation so only vertical bands are new.
        for (let step = 1; step <= 8; step++) {
          tracker.recordRun({
            workspace: shaft,
            parentProject: proj,
            currentSpace: "overworld",
            currentPosition: [0, 64 - step * 8, 0],
            at: step * 6 * MINUTE,
            hasToolCalls: true,
          });
        }
        assert.equal(checkpointHits, 0, `${tc.label}: vertical shaft descent shields checkpoint hook`);
      }
    }
  });

  it("classifies behavioral upkeep on general stages and carries closedStages/reworkOnlineMs across approach switches", () => {
    const MINUTE = 60_000;
    const projectWith = (approachId: string, done = false): WorkingContext => workspace({
      workspaceId: "ws_proj_rework",
      horizon: "project",
      approach: { id: approachId, summary: `Plan ${approachId}`, targetMilestoneId: "m1", declaredAt: 0 },
      milestones: [
        { id: "m1", title: "Primary goal", status: done ? "done" : "active", updatedAt: 0 },
        { id: "m_pre", title: "Upgrade tier", status: "pending", updatedAt: 0 },
      ],
    });

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly action?: string;
      readonly extraAction?: string;
      readonly parentMilestoneId: string;
      readonly moveToUnvisited?: boolean;
      readonly expectReworkMs: number;
    }> = [
      { label: "general stage doing crafting/upkeep in visited area counts as rework", action: "item.craft", parentMilestoneId: "m1", expectReworkMs: 20 * MINUTE },
      { label: "general stage doing building is not classified as upkeep rework", action: "item.craft", extraAction: "block.place", parentMilestoneId: "m1", expectReworkMs: 0 },
      { label: "general stage exploring unvisited sectors is not classified as upkeep rework", action: "resource.gather", parentMilestoneId: "m1", moveToUnvisited: true, expectReworkMs: 0 },
      { label: "explicit prerequisite milestone stage is never classified as rework", action: "item.craft", parentMilestoneId: "m_pre", expectReworkMs: 0 },
    ];

    for (const tc of cases) {
      const tracker = createGoalProgressTracker({
        sessionKey: `general-upkeep-${tc.label}`,
        initialVisitedSectors: { overworld: ["0,8,0"] },
      });
      const proj = projectWith("app_1");
      const stage = workspace({
        workspaceId: "ws_gen",
        horizon: "stage",
        goalKind: "general",
        parentWorkspaceId: proj.workspaceId,
        parentMilestoneId: tc.parentMilestoneId,
      });
      tracker.observeWorld({ workspace: stage, parentProject: proj, currentSpace: "overworld", currentPosition: [0, 64, 0], at: 0 });
      if (tc.action) tracker.recordAction(tc.action);
      if (tc.extraAction) tracker.recordAction(tc.extraAction);
      tracker.observeWorld({
        workspace: stage,
        parentProject: proj,
        currentSpace: "overworld",
        currentPosition: tc.moveToUnvisited ? [40, 64, 0] : [2, 64, 0],
        at: 20 * MINUTE,
      });
      assert.equal(tracker.readApproachLedger(20 * MINUTE)?.reworkAndUpkeepOnlineMs, tc.expectReworkMs, tc.label);

      // Verify observedUpkeep round-trips cleanly across restart.
      const saved = JSON.parse(JSON.stringify(tracker.exportExplorationLedger(20 * MINUTE)));
      const restored = createGoalProgressTracker({
        sessionKey: `general-upkeep-restored-${tc.label}`,
        ...parseExplorationLedgerFile(saved),
      });
      assert.equal(restored.readApproachLedger(20 * MINUTE)?.reworkAndUpkeepOnlineMs, tc.expectReworkMs, `${tc.label}: persisted`);
    }

    // Cross-approach rename preserves cumulative closedStages and reworkOnlineMs in projectSinceLastMilestone.
    const cross = createGoalProgressTracker({
      sessionKey: "cross-approach-rework",
      initialVisitedSectors: { overworld: ["0,8,0"] },
    });
    const s1 = workspace({ workspaceId: "s1", horizon: "stage", goalKind: "general", parentWorkspaceId: "ws_proj_rework", parentMilestoneId: "m1" });
    cross.observeWorld({ workspace: s1, parentProject: projectWith("app_1"), currentSpace: "overworld", currentPosition: [0, 64, 0], at: 0 });
    cross.recordAction("item.craft");
    cross.observeWorld({ workspace: null, previousWorkspace: { ...s1, lifecycle: "closed" }, parentProject: projectWith("app_1"), at: 20 * MINUTE });

    const s2 = workspace({ workspaceId: "s2", horizon: "stage", goalKind: "gathering", parentWorkspaceId: "ws_proj_rework", parentMilestoneId: "m1" });
    cross.observeWorld({ workspace: s2, parentProject: projectWith("app_2"), at: 20 * MINUTE });
    cross.observeWorld({ workspace: null, previousWorkspace: { ...s2, lifecycle: "closed" }, parentProject: projectWith("app_2"), at: 35 * MINUTE });

    const s3 = workspace({ workspaceId: "s3", horizon: "stage", goalKind: "exploration", parentWorkspaceId: "ws_proj_rework", parentMilestoneId: "m1" });
    cross.observeWorld({ workspace: s3, parentProject: projectWith("app_3"), at: 35 * MINUTE });
    cross.observeWorld({ workspace: s3, parentProject: projectWith("app_3"), at: 45 * MINUTE });

    const summary = cross.readApproachLedger(45 * MINUTE)?.projectSinceLastMilestone;
    assert.deepEqual(summary, {
      onlineMs: 45 * MINUTE,
      approachSwitches: 2,
      setbacks: 0,
      stagesInterruptedBySetback: 0,
      closedStages: 2,
      reworkOnlineMs: 35 * MINUTE,
    });
    // Persists across restart and resets when milestone advances.
    const reloaded = createGoalProgressTracker({
      sessionKey: "cross-approach-rework-reloaded",
      ...parseExplorationLedgerFile(JSON.parse(JSON.stringify(cross.exportExplorationLedger(45 * MINUTE)))),
    });
    assert.deepEqual(reloaded.readApproachLedger()?.projectSinceLastMilestone, summary);
    cross.observeWorld({ workspace: s3, parentProject: projectWith("app_3", true), at: 46 * MINUTE });
    assert.equal(cross.readApproachLedger(46 * MINUTE)?.projectSinceLastMilestone, undefined);
  });

  it("reports per-space stageSpaceOnlineMs separately from total stageOnlineMs across space switches and offline gaps", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "stage-space-online-ms" });
    const stage = workspace({ workspaceId: "ws_space_time", horizon: "stage", goalKind: "gathering" });
    const MIN = 60_000;
    tracker.observeWorld({ workspace: stage, currentSpace: "overworld", currentPosition: [0, 64, 0], at: 0 });
    tracker.observeWorld({ workspace: stage, currentSpace: "overworld", currentPosition: [16, 64, 0], at: 10 * MIN });
    const inOverworld = tracker.runtimeFacts(10 * MIN);
    assert.equal(inOverworld?.stageOnlineMs, 10 * MIN);
    assert.equal(inOverworld?.stageSpaceOnlineMs, 10 * MIN);

    // Switch into a second space at 10m; total stage time continues while space time resets.
    tracker.observeWorld({ workspace: stage, currentSpace: "the_nether", currentPosition: [-10, 33, 18], at: 10 * MIN });
    const afterTwoMin = tracker.runtimeFacts(12 * MIN);
    assert.equal(afterTwoMin?.stageOnlineMs, 12 * MIN);
    assert.equal(afterTwoMin?.stageSpaceOnlineMs, 2 * MIN);

    // Offline interval leaves space unknown until re-observed, then resumes excluding offline gap.
    const offline = [{ from: 12 * MIN, to: 17 * MIN }];
    const beforeReconnect = tracker.runtimeFacts(19 * MIN, offline);
    assert.equal(beforeReconnect?.stageOnlineMs, 14 * MIN);
    assert.equal(beforeReconnect?.stageSpaceOnlineMs, undefined);

    tracker.observeWorld({ workspace: stage, currentSpace: "the_nether", currentPosition: [-12, 33, 18], at: 19 * MIN });
    const afterReconnect = tracker.runtimeFacts(19 * MIN, offline);
    assert.equal(afterReconnect?.stageOnlineMs, 14 * MIN);
    assert.equal(afterReconnect?.stageSpaceOnlineMs, 4 * MIN);
  });

  it("accumulates idleWaitMs on the active approach, clamps early-replacement reductions, carries across switches, persists, and resets on milestone completion", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "idle-wait-ledger" });
    const MIN = 60_000;
    const projectWith = (approachId: string, milestoneDone = false) => workspace({
      workspaceId: "ws_proj",
      horizon: "project",
      approach: { id: approachId, summary: approachId, targetMilestoneId: "m1", declaredAt: 1 },
      milestones: [{ id: "m1", title: "Finish", status: milestoneDone ? "done" : "active", updatedAt: 1 }],
    });
    const s1 = workspace({ workspaceId: "ws_s1", horizon: "stage", parentWorkspaceId: "ws_proj", goalKind: "gathering" });
    const s2 = workspace({ workspaceId: "ws_s2", horizon: "stage", parentWorkspaceId: "ws_proj", goalKind: "gathering" });

    // Before any active approach, recordIdleWait is a no-op.
    tracker.recordIdleWait(120_000);
    assert.equal(tracker.readApproachLedger(), undefined);

    tracker.observeWorld({ workspace: s1, parentProject: projectWith("app_1"), at: 0 });
    tracker.recordIdleWait(120_000);
    tracker.recordIdleWait(-30_000); // clamped early replacement
    tracker.recordIdleWait(90_000);
    assert.equal(tracker.readApproachLedger(5 * MIN)?.idleWaitMs, 180_000);

    // Negative delta never drops below 0.
    tracker.recordIdleWait(-999_000);
    assert.equal(tracker.readApproachLedger(5 * MIN)?.idleWaitMs, undefined);
    tracker.recordIdleWait(180_000);

    // Switch approach without milestone completion: idleWaitMs carries into projectSinceLastMilestone.
    tracker.observeWorld({ workspace: s2, parentProject: projectWith("app_2"), at: 10 * MIN });
    tracker.recordIdleWait(120_000);
    const afterSwitch = tracker.readApproachLedger(15 * MIN);
    assert.equal(afterSwitch?.idleWaitMs, 120_000);
    assert.equal(afterSwitch?.projectSinceLastMilestone?.idleWaitMs, 300_000);

    // Round-trips through exploration ledger persistence.
    const reloaded = createGoalProgressTracker({
      sessionKey: "idle-wait-ledger-reloaded",
      ...parseExplorationLedgerFile(JSON.parse(JSON.stringify(tracker.exportExplorationLedger(15 * MIN)))),
    });
    assert.equal(reloaded.readApproachLedger()?.idleWaitMs, 120_000);
    assert.equal(reloaded.readApproachLedger()?.projectSinceLastMilestone?.idleWaitMs, 300_000);

    // Milestone completion resets both approach and project idle wait.
    tracker.observeWorld({ workspace: s2, parentProject: projectWith("app_2", true), at: 16 * MIN });
    assert.equal(tracker.readApproachLedger(16 * MIN)?.idleWaitMs, undefined);
    assert.equal(tracker.readApproachLedger(16 * MIN)?.projectSinceLastMilestone, undefined);
  });

  it("synchronizes out-of-band archived stage closures into approachLedger, evaluates retrospective, and persists", () => {
    const tracker = createGoalProgressTracker({ sessionKey: "sync-archived-stages" });
    const MIN = 60_000;
    const project = workspace({
      workspaceId: "ws_proj",
      horizon: "project",
      approach: { id: "app_1", summary: "Gather supplies", targetMilestoneId: "m1", expectedStages: 2, declaredAt: 1 },
      milestones: [{ id: "m1", title: "Finish", status: "active", updatedAt: 1 }],
    });
    const s1 = workspace({ workspaceId: "ws_s1", horizon: "stage", parentWorkspaceId: "ws_proj", goalKind: "exploration" });
    const s2 = workspace({ workspaceId: "ws_s2", horizon: "stage", parentWorkspaceId: "ws_proj", goalKind: "exploration" });
    const s3 = workspace({ workspaceId: "ws_s3", horizon: "stage", parentWorkspaceId: "ws_proj", goalKind: "exploration" });

    // No active approach yet -> safe no-op returning 0.
    assert.equal(tracker.markStagesClosed(["ws_s1"], { at: 0 }), 0);

    // Open and suspend three stages without closing them (simulating suspended stages auto-archived later).
    tracker.observeWorld({ workspace: s1, parentProject: project, at: 0 });
    tracker.observeWorld({ workspace: s2, parentProject: project, at: 2 * MIN });
    tracker.observeWorld({ workspace: s3, parentProject: project, at: 4 * MIN });
    assert.equal(tracker.readApproachLedger(6 * MIN)?.closedStagesWithoutMilestone, 0);

    // Closing unknown IDs does nothing; closing s1+s2+s3 settles active visit s3 and fires expected_stages_exceeded.
    assert.equal(tracker.markStagesClosed(["ws_unknown"], { at: 6 * MIN }), 0);
    assert.equal(tracker.markStagesClosed(["ws_s1", "ws_s2", "ws_s3"], { at: 6 * MIN }), 3);
    assert.equal(tracker.markStagesClosed(["ws_s1", "ws_s2", "ws_s3"], { at: 6 * MIN }), 0, "idempotent on already-closed stages");

    const ledger = tracker.readApproachLedger(6 * MIN)!;
    assert.equal(ledger.closedStagesWithoutMilestone, 3);
    assert.equal(ledger.totalOnlineMs, 6 * MIN);
    assert.deepEqual(tracker.peekMacroRetrospective(6 * MIN)?.triggerReasons, ["expected_stages_exceeded"]);

    // Persists closed=true flags and pending macro retrospective across reload.
    assert.equal(tracker.consumeVisitedDirty({ force: true, now: 6 * MIN }), true);
    const exported = tracker.exportExplorationLedger(6 * MIN);
    assert.deepEqual(
      exported.approachLedger?.stages.map((stage) => [stage.workspaceId, stage.closed]),
      [["ws_s1", true], ["ws_s2", true], ["ws_s3", true]]
    );
    const reloaded = createGoalProgressTracker({
      sessionKey: "sync-archived-stages-reloaded",
      ...parseExplorationLedgerFile(JSON.parse(JSON.stringify(exported))),
    });
    assert.equal(reloaded.readApproachLedger()?.closedStagesWithoutMilestone, 3);
    assert.deepEqual(reloaded.peekMacroRetrospective()?.triggerReasons, ["expected_stages_exceeded"]);
  });

  it("filters legacy domain retrospective reasons on load, supports markMacroRetrospectiveConsumed rollback, approach reset hooks, and selective reason disabling", () => {
    const MINUTE = 60_000;
    const project = workspace({
      workspaceId: "ws_proj_legacy",
      horizon: "project",
      approach: { id: "a1", summary: "Plan", targetMilestoneId: "m1", expectedStages: 2, declaredAt: 0 },
      milestones: [{ id: "m1", title: "Goal", status: "active", updatedAt: 0 }],
    });
    const seed = createGoalProgressTracker({ sessionKey: "seed-legacy" });
    seed.observeWorld({ workspace: project, at: 0 });
    const baseExport = JSON.parse(JSON.stringify(seed.exportExplorationLedger(10 * MINUTE)));
    const parsedLegacy = parseExplorationLedgerFile({
      ...baseExport,
      approachLedger: {
        ...baseExport.approachLedger,
        pendingMacroRetrospective: true,
        pendingMacroRetrospectiveReasons: [
          "high_rework_ratio",
          "high_commute_ratio",
          "low_verified_runway",
          "repeated_setbacks",
        ],
      },
    });
    assert.ok(parsedLegacy?.initialApproachLedger);
    assert.deepEqual(parsedLegacy.initialApproachLedger.pendingMacroRetrospectiveReasons, ["repeated_setbacks"]);
    assert.equal(parsedLegacy.initialApproachLedger.pendingMacroRetrospective, true);

    const parsedOnlyLegacy = parseExplorationLedgerFile({
      ...baseExport,
      approachLedger: {
        ...baseExport.approachLedger,
        pendingMacroRetrospective: true,
        pendingMacroRetrospectiveReasons: ["high_rework_ratio", "low_verified_runway"],
      },
    });
    assert.equal(parsedOnlyLegacy?.initialApproachLedger?.pendingMacroRetrospective, false);
    assert.deepEqual(parsedOnlyLegacy?.initialApproachLedger?.pendingMacroRetrospectiveReasons, []);

    // Selective built-in disabling, approach reset hook, and markMacroRetrospectiveConsumed + rollback.
    let resetCalls = 0;
    const tracker = createGoalProgressTracker({
      sessionKey: "retro-hooks",
      isMacroRetrospectiveReasonEnabled: (reason) => reason !== "expected_stages_exceeded",
      onMacroRetrospectiveApproachReset: () => {
        resetCalls += 1;
      },
    });
    for (let i = 1; i <= 3; i++) {
      const st = workspace({ workspaceId: `s${i}`, horizon: "stage", parentWorkspaceId: "ws_proj_legacy" });
      tracker.observeWorld({ workspace: st, parentProject: project, at: i * 10 });
      tracker.observeWorld({ workspace: { ...st, lifecycle: "closed" }, parentProject: project, at: i * 10 + 5 });
    }
    assert.equal(tracker.peekMacroRetrospective(40), undefined, "disabled built-in reason must not fire");
    assert.equal(tracker.readApproachLedger(40)?.stagesSinceLastRetrospective, 3);

    const mark = tracker.markMacroRetrospectiveConsumed(40);
    assert.ok(mark);
    assert.equal(tracker.readApproachLedger(40)?.stagesSinceLastRetrospective, 0);
    mark.restore();
    assert.equal(tracker.readApproachLedger(40)?.stagesSinceLastRetrospective, 3);

    // Reaffirming the approach notifies onMacroRetrospectiveApproachReset.
    const resetsBeforeReaffirm = resetCalls;
    tracker.observeWorld({
      workspace: { ...project, approach: { ...project.approach!, reaffirmedAt: 50 } },
      at: 50,
    });
    assert.equal(resetCalls, resetsBeforeReaffirm + 1);
  });
});

import assert from "node:assert/strict";
import test from "node:test";

import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  createWorkspaceTools,
  DEFAULT_WORKING_CONTEXT_LIMITS,
  renderWorkingContextOverview,
  resolveParentProject,
} from "@ludens/core/context-state";
import type { ToolCallContext } from "@ludens/core/tools";

function callCtx(toolCallId: string): ToolCallContext {
  return {
    sessionId: "ses_plan_test",
    runId: "run_1",
    turnId: "turn_1",
    toolCallId,
    signal: new AbortController().signal,
  };
}

test("workspace supports structured goal, incremental checklistOps, anti-thrashing revisionReason, detour + reusable anchors, and compact overview rendering", async () => {
  let now = 1_000;
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => now,
  });
  const [tool] = createWorkspaceTools({
    store,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
  });

  // 1. Create workspace with initial goal, checklist, method, anchors, and needs.
  const created = await tool!.handler(
    {
      operation: "create",
      taskRef: "nether-fortress",
      goal: "Find nether fortress and collect blaze rods",
      checklist: [
        "Reach fortress entrance",
        "Locate blaze spawner",
        "Collect 6 blaze rods",
      ],
      currentMethod: "Tunnel east at Y=67 from portal",
      anchors: [
        { label: "nether-portal", location: "(-61,70,-40)", note: "safe return portal" },
      ],
      needs: [{ resource: "cobblestone", quantity: 64, note: "bridging" }],
    },
    callCtx("tc_1")
  );
  const readFull = async (workspaceId: string, id: string) => {
    const res = await tool!.handler({ operation: "read", workspaceId }, callCtx(id));
    assert.equal(res.status, "completed");
    return JSON.parse(res.content);
  };

  assert.equal(created.status, "completed");
  const receipt1 = JSON.parse(created.content);
  assert.equal(receipt1.ok, true);
  assert.equal(receipt1.revision, 1);
  assert.equal(receipt1.goal, "Find nether fortress and collect blaze rods");
  assert.deepEqual(receipt1.checklistIds, ["chk_1", "chk_2", "chk_3"]);
  assert.equal(receipt1.checklistProgress, "0/3 done");
  assert.deepEqual(receipt1.anchorIds, ["anc_1"]);
  const ws1 = await readFull(receipt1.workspaceId, "tc_1_read");
  assert.equal(ws1.checklist.length, 3);
  assert.equal(ws1.checklist[0].id, "chk_1");
  assert.equal(ws1.anchors[0].id, "anc_1");

  // 2. Changing goal while unfinished items remain WITHOUT revisionReason fails closed.
  now = 2_000;
  const rejectedGoal = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws1.workspaceId,
      expectedRevision: 1,
      goal: "Go back to overworld and farm wheat",
    },
    callCtx("tc_2")
  );
  assert.equal(rejectedGoal.status, "failed");
  assert.match(rejectedGoal.content, /revisionReason/);

  // 3. Dropping an unfinished checklist item WITHOUT revisionReason fails closed.
  const rejectedDrop = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws1.workspaceId,
      expectedRevision: 1,
      checklistOps: [{ op: "drop", id: "chk_2" }],
    },
    callCtx("tc_3")
  );
  assert.equal(rejectedDrop.status, "failed");
  assert.match(rejectedDrop.content, /revisionReason/);

  // 4. Record frontier anchor and start a temporary resupply detour WITHOUT thrashing goal/checklist.
  now = 3_000;
  const detoured = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws1.workspaceId,
      expectedRevision: 1,
      anchors: [
        { label: "east-tunnel-frontier", location: "(180,67,-40)", note: "safe lit tunnel end" },
      ],
      setDetour: {
        reason: "Low pickaxe durability; return to portal for backup pickaxe",
        resumeAnchorId: "anc_2",
      },
    },
    callCtx("tc_4")
  );
  assert.equal(detoured.status, "completed");
  const receipt2 = JSON.parse(detoured.content);
  assert.equal(receipt2.revision, 2);
  assert.equal(receipt2.detourActive, true);
  assert.deepEqual(receipt2.anchorIds, ["anc_1", "anc_2"]);
  const ws2 = await readFull(ws1.workspaceId, "tc_4_read");
  assert.equal(ws2.unfinishedRevisions, undefined);
  assert.equal(ws2.detour.resumeAnchorId, "anc_2");
  assert.equal(ws2.goal, "Find nether fortress and collect blaze rods");

  const overviewWithDetour = renderWorkingContextOverview(ws2);
  assert.match(overviewWithDetour, /Goal: Find nether fortress/);
  assert.match(overviewWithDetour, /Active detour: Low pickaxe durability.*resume anchor: anc_2/);
  assert.match(overviewWithDetour, /Checklist \(0\/3 done\)/);
  assert.match(overviewWithDetour, /anc_2 \[east-tunnel-frontier\]: \(180,67,-40\)/);
  assert.match(overviewWithDetour, /Declared needs.*cobblestone x64/);

  // 5. Two unfinished revisions trigger factual stability note; marking an item done resets churn to 0.
  now = 4_000;
  const rev1 = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws1.workspaceId,
      expectedRevision: 2,
      clearDetour: true,
      revisionReason: "Merging spawner step into rod collection",
      checklistOps: [{ op: "drop", id: "chk_2" }],
    },
    callCtx("tc_5")
  );
  assert.equal(rev1.status, "completed");
  const ws3 = await readFull(ws1.workspaceId, "tc_5_read");
  assert.equal(ws3.detour, undefined);
  assert.equal(ws3.unfinishedRevisions, 1);

  now = 5_000;
  const rev2 = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws1.workspaceId,
      expectedRevision: 3,
      goal: "Collect blaze rods from northeast fortress",
      revisionReason: "Refining fortress direction after scouting",
    },
    callCtx("tc_6")
  );
  assert.equal(rev2.status, "completed");
  const ws4 = await readFull(ws1.workspaceId, "tc_6_read");
  assert.equal(ws4.unfinishedRevisions, 2);
  assert.match(renderWorkingContextOverview(ws4), /Plan stability fact: 2 unfinished/);

  now = 6_000;
  const doneRes = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws1.workspaceId,
      expectedRevision: 4,
      checklistOps: [
        { op: "mark_done", id: "chk_1", evidence: "reached nether_bricks at (219,60,-224)" },
      ],
    },
    callCtx("tc_7")
  );
  assert.equal(doneRes.status, "completed");
  const ws5 = await readFull(ws1.workspaceId, "tc_7_read");
  assert.equal(ws5.unfinishedRevisions, 0);
  assert.equal(ws5.lastProgressAt, 6_000);
  const finalOverview = renderWorkingContextOverview(ws5);
  assert.match(finalOverview, /Checklist \(1\/2 done\)/);
  assert.match(finalOverview, /\[x\] chk_1: Reach fortress entrance \(evidence: reached nether_bricks/);
  assert.doesNotMatch(finalOverview, /Plan stability fact/);
});

test("workspace prunes oldest dropped/done checklist items when adding beyond 16 while still enforcing the 16-entry cap on active items", async () => {
  let now = 1_000;
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => now,
  });
  const [tool] = createWorkspaceTools({
    store,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
  });
  assert.ok(tool);

  const initialItems = Array.from({ length: 16 }, (_, idx) => `Step ${idx + 1}`);
  const created = await tool!.handler(
    {
      operation: "create",
      taskRef: "long-expedition",
      summary: "Long-running multi-stage plan",
      goal: "Complete multi-stage expedition",
      checklist: initialItems,
    },
    callCtx("tc_p1")
  );
  assert.equal(created.status, "completed");
  const ws = JSON.parse(created.content);

  // Adding a 17th active item with 16 active items must still be rejected.
  const activeOverflow = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws.workspaceId,
      expectedRevision: 1,
      checklistOps: [{ op: "add", text: "Step 17 while all 16 active" }],
    },
    callCtx("tc_p2")
  );
  assert.equal(activeOverflow.status, "failed");
  assert.equal(JSON.parse(activeOverflow.content).reasonCode, "budget_exceeded");

  // Dropping 1 item and marking 1 item done lets new adds prune closed entries cleanly.
  now = 2_000;
  const prunedAdd = await tool!.handler(
    {
      operation: "update",
      workspaceId: ws.workspaceId,
      expectedRevision: 1,
      revisionReason: "Retiring obsolete step and recording completed step",
      checklistOps: [
        { op: "drop", id: "chk_1" },
        { op: "mark_done", id: "chk_2", evidence: "verified" },
        { op: "add", text: "Step 17" },
        { op: "add", text: "Step 18" },
      ],
    },
    callCtx("tc_p3")
  );
  assert.equal(prunedAdd.status, "completed");
  const receipt = JSON.parse(prunedAdd.content);
  assert.equal(receipt.revision, 2);
  assert.equal(receipt.checklistIds.length, 16);
  const ids = receipt.checklistIds as string[];
  assert.equal(ids.includes("chk_1"), false, "oldest dropped item should be pruned");
  assert.equal(ids.includes("chk_2"), false, "oldest done item should be pruned when needed");
  assert.equal(ids.includes("chk_17"), true);
  assert.equal(ids.includes("chk_18"), true);
});

test("dual-horizon project + linked stage workspaces, milestoneOps, stale summary tagging, and progress/detour facts", async () => {
  let now = 10_000;
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => now,
  });
  const [tool] = createWorkspaceTools({
    store,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
  });

  // 1. Create long-horizon project workspace with structured milestones.
  const projCreated = await tool!.handler(
    {
      operation: "create",
      taskRef: "sustainable-base",
      horizon: "project",
      goal: "Establish sustainable base and steady food supply",
      milestones: [
        { title: "Build sheltered workroom", successCriterion: "Enclosed lit room with storage" },
        "Build irrigated crop plot",
        "Upgrade to durable tools",
      ],
      summary: "Initial project charter",
    },
    callCtx("tc_dh_1")
  );
  assert.equal(projCreated.status, "completed");
  const projReceipt = JSON.parse(projCreated.content);
  assert.equal(projReceipt.horizon, "project");
  assert.deepEqual(projReceipt.milestoneIds, ["ms_1", "ms_2", "ms_3"]);
  assert.equal(projReceipt.milestoneProgress, "0/3 done");

  // Activate ms_1, then switch active to ms_2 (ms_1 demotes back to pending), then mark ms_1 done.
  now = 20_000;
  const msUpdate1 = await tool!.handler(
    {
      operation: "update",
      workspaceId: projReceipt.workspaceId,
      expectedRevision: 1,
      milestoneOps: [{ op: "activate", id: "ms_1" }],
    },
    callCtx("tc_dh_2")
  );
  assert.equal(msUpdate1.status, "completed");

  now = 30_000;
  const msUpdate2 = await tool!.handler(
    {
      operation: "update",
      workspaceId: projReceipt.workspaceId,
      expectedRevision: 2,
      milestoneOps: [
        { op: "mark_done", id: "ms_1", evidence: "room enclosed and lit" },
        { op: "activate", id: "ms_2" },
        { op: "defer", id: "ms_3", note: "wait for surplus iron" },
      ],
    },
    callCtx("tc_dh_3")
  );
  assert.equal(msUpdate2.status, "completed");
  assert.equal(JSON.parse(msUpdate2.content).milestoneProgress, "1/3 done");

  // Dropping an unfinished milestone without revisionReason fails closed; with revisionReason and add works.
  const msDropFail = await tool!.handler(
    {
      operation: "update",
      workspaceId: projReceipt.workspaceId,
      expectedRevision: 3,
      milestoneOps: [{ op: "drop", id: "ms_2" }],
    },
    callCtx("tc_dh_4")
  );
  assert.equal(msDropFail.status, "failed");
  assert.match(msDropFail.content, /revisionReason/);

  const msAddAndDrop = await tool!.handler(
    {
      operation: "update",
      workspaceId: projReceipt.workspaceId,
      expectedRevision: 3,
      revisionReason: "Replacing milestone 3 scope and adding exploration milestone",
      milestoneOps: [
        { op: "add", title: "Map surrounding biome", successCriterion: "4 directions charted" },
        { op: "drop", id: "ms_3", note: "superseded" },
      ],
    },
    callCtx("tc_dh_4b")
  );
  assert.equal(msAddAndDrop.status, "completed");
  const projFull = await store.get("ses_plan_test", projReceipt.workspaceId);
  assert.ok(projFull !== null);
  const projectOverview = renderWorkingContextOverview(projFull);
  assert.match(projectOverview, /Milestones \(1\/3 done\):/);
  assert.match(projectOverview, /\[x\] ms_1: Build sheltered workroom \[done when: Enclosed lit room with storage\] \(evidence: room enclosed and lit\)/);
  assert.match(projectOverview, /\[>\] ms_2: Build irrigated crop plot/);
  assert.match(projectOverview, /\[ \] ms_4: Map surrounding biome \[done when: 4 directions charted\]/);
  assert.doesNotMatch(projectOverview, /ms_3/);

  // 2. Create a linked stage workspace while project remains open.
  // Reject non-existent parentWorkspaceId on create.
  const missingParentCreate = await tool!.handler(
    {
      operation: "create",
      horizon: "stage",
      parentWorkspaceId: "ws_missing_parent",
      goal: "Should fail",
    },
    callCtx("tc_dh_4c")
  );
  assert.equal(missingParentCreate.status, "failed");

  now = 40_000;
  const stageCreated = await tool!.handler(
    {
      operation: "create",
      taskRef: "irrigate-plot",
      horizon: "stage",
      parentWorkspaceId: projReceipt.workspaceId,
      goal: "Level and irrigate 9x9 plot",
      summary: "Old note: 2 seeds only, blocked",
      checklist: ["Clear topsoil", "Place center water", "Plant seeds"],
    },
    callCtx("tc_dh_5")
  );
  assert.equal(stageCreated.status, "completed");
  const stageReceipt = JSON.parse(stageCreated.content);
  assert.equal(stageReceipt.horizon, "stage");
  assert.equal(stageReceipt.parentWorkspaceId, projReceipt.workspaceId);

  // Reject linking to self, non-existent, or closed parent on update/create.
  const badParentSelf = await tool!.handler(
    {
      operation: "update",
      workspaceId: stageReceipt.workspaceId,
      expectedRevision: 1,
      parentWorkspaceId: stageReceipt.workspaceId,
    },
    callCtx("tc_dh_6")
  );
  assert.equal(badParentSelf.status, "failed");

  const badParentMissing = await tool!.handler(
    {
      operation: "update",
      workspaceId: stageReceipt.workspaceId,
      expectedRevision: 1,
      parentWorkspaceId: "ws_does_not_exist",
    },
    callCtx("tc_dh_6b")
  );
  assert.equal(badParentMissing.status, "failed");

  const closedParent = await store.create({
    sessionId: "ses_plan_test",
    horizon: "project",
    goal: "Temp closed project",
    select: false,
  });
  await store.setLifecycle({
    sessionId: "ses_plan_test",
    workspaceId: closedParent.workspaceId,
    expectedRevision: 1,
    operationId: "tc_dh_close_parent",
    lifecycle: "closed",
  });
  const badParentClosed = await tool!.handler(
    {
      operation: "update",
      workspaceId: stageReceipt.workspaceId,
      expectedRevision: 1,
      parentWorkspaceId: closedParent.workspaceId,
    },
    callCtx("tc_dh_6c")
  );
  assert.equal(badParentClosed.status, "failed");
  const badParentClosedCreate = await tool!.handler(
    {
      operation: "create",
      horizon: "stage",
      parentWorkspaceId: closedParent.workspaceId,
      goal: "Should fail closed parent",
      select: false,
    },
    callCtx("tc_dh_6d")
  );
  assert.equal(badParentClosedCreate.status, "failed");

  // Advance stage 3 revisions with newer findings WITHOUT updating summary -> triggers stale summary tag.
  for (let rev = 1; rev <= 3; rev += 1) {
    now += 60_000;
    const upd = await tool!.handler(
      {
        operation: "update",
        workspaceId: stageReceipt.workspaceId,
        expectedRevision: rev,
        addFindings: [
          {
            statement: `Observed finding #${rev}: 12 seeds available in backpack`,
            kind: "extracted",
          },
        ],
        ...(rev === 2
          ? { setDetour: { reason: "Recover health before nightfall" } }
          : {}),
      },
      callCtx(`tc_dh_stale_${rev}`)
    );
    assert.equal(upd.status, "completed");
  }

  const activeStage = await store.getActive("ses_plan_test");
  assert.ok(activeStage !== null);
  const parent = await resolveParentProject(store, "ses_plan_test", activeStage);
  assert.equal(parent?.workspaceId, projReceipt.workspaceId);

  // Render overview with parentProject, stale summary, progress fact, and detour age fact.
  const overview = renderWorkingContextOverview(
    activeStage,
    DEFAULT_WORKING_CONTEXT_LIMITS,
    {
      parentProject: parent,
      onlineNowMs: now + 10 * 60_000,
      runsSinceLastProgress: 9,
      detourOnlineMs: 7 * 60_000,
    }
  );
  assert.match(overview, /Long-horizon project ws_.*milestones 1\/3 done/);
  assert.match(overview, /\[x\] ms_1: Build sheltered workroom/);
  assert.match(overview, /\[>\] ms_2: Build irrigated crop plot/);
  assert.match(overview, /\[ \] ms_4: Map surrounding biome/);
  assert.doesNotMatch(overview, /ms_3/);
  assert.match(overview, /Detour age fact: active detour has remained open for ~7m online/);
  assert.match(overview, /Progress fact: 9 run\(s\).*since last checklist\/milestone completion/);
  assert.match(overview, /Summary \(stale: rev 1, 3 newer revision\(s\), 3 newer finding\(s\) — verify against live observations\):/);

  // Refreshing summary clears the stale tag.
  now += 60_000;
  const refreshed = await tool!.handler(
    {
      operation: "update",
      workspaceId: stageReceipt.workspaceId,
      expectedRevision: 4,
      summary: "12 seeds ready; resuming plot after healing",
    },
    callCtx("tc_dh_refresh")
  );
  assert.equal(refreshed.status, "completed");
  const refreshedStage = await store.getActive("ses_plan_test");
  assert.ok(refreshedStage !== null);
  const freshOverview = renderWorkingContextOverview(refreshedStage);
  assert.doesNotMatch(freshOverview, /Summary \(stale:/);
  assert.match(freshOverview, /Summary: 12 seeds ready/);

  // Implicit open project fallback works when stage has no explicit parentWorkspaceId.
  const unlinked = await tool!.handler(
    {
      operation: "update",
      workspaceId: stageReceipt.workspaceId,
      expectedRevision: 5,
      parentWorkspaceId: null,
    },
    callCtx("tc_dh_unlink")
  );
  assert.equal(unlinked.status, "completed");
  const unlinkedStage = await store.getActive("ses_plan_test");
  assert.ok(unlinkedStage !== null);
  assert.equal(unlinkedStage.parentWorkspaceId, undefined);
  const implicitParent = await resolveParentProject(
    store,
    "ses_plan_test",
    unlinkedStage
  );
  assert.equal(implicitParent?.workspaceId, projReceipt.workspaceId);
  // Active project never resolves itself as its own parent.
  assert.equal(
    await resolveParentProject(store, "ses_plan_test", parent!),
    undefined
  );

  // Stale currentMethod detection: lags behind newer summary or >=3 revisions, clears on refresh.
  const withOldMethod = await store.create({
    sessionId: "ses_plan_test",
    horizon: "stage",
    goal: "Prepare mine",
    currentMethod: "Chop birch logs for charcoal",
    summary: "Initial plan",
  });
  assert.equal(withOldMethod.currentMethodRevision, 1);
  assert.doesNotMatch(renderWorkingContextOverview(withOldMethod), /Current method \(stale:/);

  const summaryAdvanced = await store.update({
    sessionId: "ses_plan_test",
    workspaceId: withOldMethod.workspaceId,
    expectedRevision: 1,
    operationId: "tc_method_stale_1",
    summary: "Torches crafted from coal; charcoal no longer needed",
  });
  assert.match(
    renderWorkingContextOverview(summaryAdvanced),
    /Current method \(stale: rev 1, 1 newer revision\(s\) — verify or update with context__workspace\): Chop birch logs for charcoal/
  );

  const methodRefreshed = await store.update({
    sessionId: "ses_plan_test",
    workspaceId: withOldMethod.workspaceId,
    expectedRevision: 2,
    operationId: "tc_method_refresh_1",
    currentMethod: "Dig sandstone staircase down to y<=32",
  });
  assert.equal(methodRefreshed.currentMethodRevision, 3);
  const refreshedMethodOverview = renderWorkingContextOverview(methodRefreshed);
  assert.doesNotMatch(refreshedMethodOverview, /Current method \(stale:/);
  assert.match(refreshedMethodOverview, /Current method: Dig sandstone staircase down to y<=32/);

  // Cover legacy undefined currentMethodRevision/summaryRevision fallbacks and revision-lag branch.
  const lagCases = [
    {
      label: "legacy undefined currentMethodRevision at rev 1 stays fresh",
      ws: { ...methodRefreshed, revision: 1, summary: "", summaryRevision: undefined, currentMethodRevision: undefined },
      expectStale: false,
    },
    {
      label: "legacy undefined currentMethodRevision at rev 4 with empty summary triggers lag staleness",
      ws: { ...methodRefreshed, revision: 4, summary: "", summaryRevision: undefined, currentMethodRevision: undefined },
      expectStale: true,
    },
    {
      label: "explicit currentMethodRevision=2 at rev 4 with undefined summaryRevision stays fresh",
      ws: { ...methodRefreshed, revision: 4, summary: "note", summaryRevision: undefined, currentMethodRevision: 2 },
      expectStale: false,
    },
  ] as const;
  for (const tc of lagCases) {
    const rendered = renderWorkingContextOverview(tc.ws);
    if (tc.expectStale) {
      assert.match(rendered, /Current method \(stale: rev 1, 3 newer revision\(s\)/, tc.label);
    } else {
      assert.doesNotMatch(rendered, /Current method \(stale:/, tc.label);
    }
  }
});

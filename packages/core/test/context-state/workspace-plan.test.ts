import assert from "node:assert/strict";
import test from "node:test";

import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  createWorkspaceTools,
  DEFAULT_WORKING_CONTEXT_LIMITS,
  renderWorkingContextOverview,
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
  assert.equal(created.status, "completed");
  const ws1 = JSON.parse(created.content);
  assert.equal(ws1.revision, 1);
  assert.equal(ws1.goal, "Find nether fortress and collect blaze rods");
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
  const ws2 = JSON.parse(detoured.content);
  assert.equal(ws2.revision, 2);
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
  const ws3 = JSON.parse(rev1.content);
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
  const ws4 = JSON.parse(rev2.content);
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
  const ws5 = JSON.parse(doneRes.content);
  assert.equal(ws5.unfinishedRevisions, 0);
  assert.equal(ws5.lastProgressAt, 6_000);
  const finalOverview = renderWorkingContextOverview(ws5);
  assert.match(finalOverview, /Checklist \(1\/2 done\)/);
  assert.match(finalOverview, /\[x\] chk_1: Reach fortress entrance \(evidence: reached nether_bricks/);
  assert.doesNotMatch(finalOverview, /Plan stability fact/);
});

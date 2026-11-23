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

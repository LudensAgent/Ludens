import assert from "node:assert/strict";
import test from "node:test";
import { createInMemoryWorkingContextPersistence, createWorkspaceTools } from "@ludensagent/core/context-state";
import { validateToolArguments } from "@ludensagent/core/tools/validation.ts";
import { testContext } from "../tools/helpers.ts";
import { createTestStore, SESSION, updateOf } from "./workspace-test-helpers.ts";

test("project rejects execution writes and preserves its revision", async () => {
  const { store } = createTestStore();
  for (const field of [{ checklist: [] }, { needs: [] }, { currentMethod: "method" }, { exitCriterion: "exit" }]) {
    await assert.rejects(store.create({ sessionId: SESSION, horizon: "project", ...field }), /parentWorkspaceId/, JSON.stringify(field));
  }
  await store.create({ sessionId: SESSION, horizon: "project" });
  for (const field of [
    { setNeeds: [] }, { setDetour: { reason: "detour" } }, { currentMethod: "method" }, { exitCriterion: "exit" },
    ...(["add", "activate", "reopen"] as const).map(op => ({ checklistOps: [{ op, id: "chk_1", text: "new" }] })),
  ]) {
    await assert.rejects(store.update(updateOf(1, "op_bad", field)), /parentWorkspaceId/, JSON.stringify(field));
  }
  assert.equal((await store.getActive(SESSION))?.revision, 1);
});

test("stage checklist budget applies to the final unfinished count", async () => {
  const { store } = createTestStore({ limits: { maxStageChecklistItems: 1 } });
  await assert.rejects(store.create({ sessionId: SESSION, horizon: "stage", checklist: ["A", "B"] }), /context__agenda/);
  const stage = await store.create({ sessionId: SESSION, horizon: "stage", checklist: ["A"] });
  const update = (ops: Parameters<typeof store.update>[0]["checklistOps"]) =>
    store.update({ ...updateOf(1, "op_stage"), workspaceId: stage.workspaceId, checklistOps: ops! });
  await assert.rejects(update([{ op: "add", text: "B" }]), /context__agenda/);
  const result = await update([{ op: "add", text: "B" }, { op: "mark_done", id: "chk_1" }]);
  assert.deepEqual(result.checklist?.map(item => item.status), ["done", "pending"]);
});

test("legacy project records remain readable and accept cleanup in place", async () => {
  const { store, persistence } = createTestStore();
  const stage = await store.create({ sessionId: SESSION, checklist: ["one", "two"], currentMethod: "original",
    needs: [{ resource: "supply", quantity: 2 }], switchKind: "blocked", constraints: [{ text: "Old limit" }] });
  const legacy = { ...stage, horizon: "project" as const, detour: { reason: "pause", startedAt: 1 } };
  await persistence.save(SESSION, { formatVersion: 1, workspace: legacy, operations: [] });
  assert.deepEqual(await store.get(SESSION, stage.workspaceId), legacy);
  const updated = await store.update(updateOf(1, "cleanup", {
    checklistOps: [{ op: "mark_done", id: "chk_1" }, { op: "drop", id: "chk_2" }],
    revisionReason: "clean up", clearDetour: true, summary: "cleaned", goal: "long term",
    milestoneOps: [{ op: "add", title: "phase" }], addFindings: [{ statement: "fact", kind: "extracted" }],
    addUncertainties: ["unknown"], addConflicts: ["conflict"], addPendingQueries: ["query"],
    addAnchors: [{ label: "site", location: "point" }],
  }));
  assert.deepEqual(updated.checklist?.map(item => item.status), ["done", "dropped"]);
  assert.equal(updated.currentMethod, "original");
  assert.equal(updated.detour, undefined);
  assert.equal(updated.milestones?.[0].title, "phase");
  assert.deepEqual(updated.constraints, legacy.constraints);
  const cleaned = await store.update(updateOf(2, "remove", {
    removeAnchorIds: ["anc_1"], removeConstraintIds: [legacy.constraints[0].id],
    addConstraints: [{ text: "New limit", revisitWhen: "Supply increases" }],
  }));
  assert.equal(cleaned.anchors?.length ?? 0, 0);
  assert.deepEqual(cleaned.constraints.map(({ text, revisitWhen }) => [text, revisitWhen]), [["New limit", "Supply increases"]]);
});

test("stage ties persist through update, summary and close receipt", async () => {
  const { store, limits } = createTestStore();
  const [tool] = createWorkspaceTools({ store, limits });
  const call = (args: Record<string, unknown>, id: string) => tool.handler(args, { ...testContext(), sessionId: SESSION, toolCallId: id });
  const properties = tool.parameters.properties as Record<string, { maxLength?: number }>;
  for (const key of ["parentMilestoneId", "agendaItemId"]) {
    assert.equal(properties[key].maxLength, 80, key);
    for (const bad of ["", " ", "x".repeat(81), 10]) {
      assert.equal((await call({ operation: "create", horizon: "stage", [key]: bad }, "bad")).metadata?.errorCode, "invalid_request", key);
    }
  }
  const created = await call({ operation: "create", horizon: "stage", parentMilestoneId: "ms_1", agendaItemId: "ag_2" }, "create");
  const { workspaceId } = JSON.parse(created.content);
  assert.equal(JSON.parse(created.content).agendaItemId, "ag_2");
  const changed = await call({ operation: "update", workspaceId, expectedRevision: 1, parentMilestoneId: "ms_4", agendaItemId: "ag_1" }, "link");
  assert.equal(changed.status, "completed", changed.content);
  const [summary] = await store.list(SESSION);
  assert.equal(summary.parentMilestoneId, "ms_4");
  assert.equal(summary.agendaItemId, "ag_1");
  const result = await call({ operation: "close", workspaceId, expectedRevision: 2 }, "close");
  assert.equal(JSON.parse(result.content).agendaItemId, "ag_1");
});

test("stage milestone links require an unfinished milestone on the specified parent project", async (t) => {
  const { store } = createTestStore();
  const parent = await store.create({
    sessionId: SESSION, horizon: "project", milestones: ["Survey", "Record", "Measure", "Compare", "Archive"],
  });
  const project = await store.update(updateOf(parent.revision, "prepare_milestones", {
    workspaceId: parent.workspaceId,
    milestoneOps: [
      { op: "mark_done", id: "ms_2" }, { op: "activate", id: "ms_3" },
      { op: "defer", id: "ms_4" }, { op: "drop", id: "ms_5" },
    ],
    revisionReason: "Archive is outside the project scope",
  }));
  const stageInput = { sessionId: SESSION, horizon: "stage" as const, parentWorkspaceId: project.workspaceId };
  const onParent = `on parent project ${project.workspaceId}`;
  const guidance = "link to an open/active milestone, omit parentMilestoneId, or reopen it on the parent project first";
  for (const [parentMilestoneId, status, problem] of [
    ["ms_1", "pending", undefined],
    ["ms_2", "done", `is already done ${onParent}; ${guidance}`],
    ["ms_3", "active", undefined],
    ["ms_4", "deferred", undefined],
    ["ms_5", "dropped", `is already dropped ${onParent}; ${guidance}`],
    ["ms_missing", "missing", `was not found ${onParent}`],
  ] as const) {
    await t.test(status, async () => {
      const stage = await store.create(stageInput);
      const before = await store.list(SESSION);
      for (const operation of ["create", "update"] as const) {
        const write = operation === "create"
          ? store.create({ ...stageInput, parentMilestoneId })
          : store.update(updateOf(stage.revision, "link", { workspaceId: stage.workspaceId, parentMilestoneId }));
        if (problem) {
          const message = `parentMilestoneId "${parentMilestoneId}" ${problem}`;
          await assert.rejects(write, { code: "invalid_request", message }, operation);
        } else {
          assert.equal((await write).parentMilestoneId, parentMilestoneId, operation);
        }
      }
      if (problem) assert.deepEqual(await store.list(SESSION), before);
    });
  }
  assert.deepEqual(await store.get(SESSION, project.workspaceId), project);
});

test("stage milestone lookup is limited to open project parents", async () => {
  const { store } = createTestStore();
  for (const [horizon, lifecycle] of [["stage", "open"], ["project", "suspended"]] as const) {
    const parent = await store.create({ sessionId: SESSION, horizon, select: false });
    if (lifecycle === "suspended") {
      await store.setLifecycle({ ...updateOf(parent.revision, "suspend"), workspaceId: parent.workspaceId, lifecycle });
    }
    const stage = await store.create({
      sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId, parentMilestoneId: "ms_1",
    });
    assert.equal(stage.parentMilestoneId, "ms_1", `${lifecycle} ${horizon} parent`);
  }
});

test("moving a linked stage checks the milestone on the new parent project", async () => {
  const { store } = createTestStore();
  const original = await store.create({ sessionId: SESSION, horizon: "project", milestones: ["Survey"] });
  const target = await store.create({ sessionId: SESSION, horizon: "project" });
  const stage = await store.create({
    sessionId: SESSION, horizon: "stage", parentWorkspaceId: original.workspaceId, parentMilestoneId: "ms_1",
  });
  const move = updateOf(stage.revision, "move", { workspaceId: stage.workspaceId, parentWorkspaceId: target.workspaceId });
  await assert.rejects(store.update(move), {
    code: "invalid_request", message: `parentMilestoneId "ms_1" was not found on parent project ${target.workspaceId}`,
  });
  assert.deepEqual(await store.get(SESSION, stage.workspaceId), stage);

  await store.update(updateOf(target.revision, "add_milestones", {
    workspaceId: target.workspaceId, milestoneOps: [{ op: "add", title: "Measure" }, { op: "add", title: "Compare" }],
  }));
  const moved = await store.update({ ...move, parentMilestoneId: "ms_2" });
  assert.equal(moved.parentWorkspaceId, target.workspaceId);
  assert.equal(moved.parentMilestoneId, "ms_2");
});

test("a persisted stage still loads after its parent milestone is done", async () => {
  const { store, persistence } = createTestStore();
  const parent = await store.create({ sessionId: SESSION, horizon: "project", milestones: ["Survey"] });
  const stage = await store.create({ sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId });
  const link = updateOf(stage.revision, "link", { workspaceId: stage.workspaceId, parentMilestoneId: "ms_1" });
  const linked = await store.update(link);
  const completed = await store.update(updateOf(parent.revision, "complete", {
    workspaceId: parent.workspaceId, milestoneOps: [{ op: "mark_done", id: "ms_1" }],
  }));
  assert.equal(completed.milestones?.[0].status, "done");

  const { store: reloaded } = createTestStore({ persistence });
  assert.deepEqual(await reloaded.get(SESSION, stage.workspaceId), linked);
  assert.deepEqual(await reloaded.update(link), linked);
  const noted = await reloaded.update(updateOf(linked.revision, "add_summary", {
    workspaceId: stage.workspaceId, summary: "Survey recorded",
  }));
  assert.equal(noted.parentMilestoneId, "ms_1");
});

test("default stage capacity and link lengths apply through store writes", async () => {
  for (const maxStageChecklistItems of [0, -1, 1.5]) assert.throws(() => createTestStore({ limits: { maxStageChecklistItems } }), /positive integer/);
  const { store } = createTestStore();
  const stage = await store.create({ sessionId: SESSION, horizon: "stage",
    checklist: Array.from({ length: 8 }, (_, i) => String(i)), agendaItemId: "a".repeat(80) });
  for (const invalid of [{ agendaItemId: " " }, { parentMilestoneId: "m".repeat(81) }, { checklistOps: [{ op: "add" as const, text: "9" }] }]) {
    await assert.rejects(store.update({ ...updateOf(1, "invalid", invalid), workspaceId: stage.workspaceId }), { code: "invalid_request" });
  }
});

test("stage closure reconciles the open parent only with explicit inputs", async () => {
  for (const [label, fields, labels, revision, progress] of [
    ["receipt only", {}, ["start"], 1, "0/2 done"],
    ["milestone only", { milestoneOps: [{ op: "mark_done", id: "ms_1" }] }, ["start"], 2, "1/2 done"],
    ["promote saved anchors", { promoteToParent: true }, ["start", "finish"], 2, "0/2 done"],
    ["empty explicit anchors", { promoteToParent: true, anchors: [] }, ["start"], 1, "0/2 done"],
    ["explicit alias", { promoteToParent: true, addAnchors: [{ label: "marker", location: "east" }] }, ["start", "marker"], 2, "0/2 done"],
    ["explicit facts", { promoteToParent: true, anchors: [], addFindings: [{ kind: "extracted", statement: "Gate open" }],
      addConstraints: [{ text: "Observe once", revisitWhen: "Gate moves" }] }, ["start"], 2, "0/2 done"],
  ] as const) {
    const { store, limits } = createTestStore();
    const [tool] = createWorkspaceTools({ store, limits });
    const parent = await store.create({ sessionId: SESSION, horizon: "project", milestones: ["Survey", "Verify"],
      anchors: [{ label: "start", location: "west" }], select: false });
    const stage = await store.create({ sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId,
      parentMilestoneId: "ms_1", anchors: [{ label: " start ", location: "west" }, { label: "finish", location: "east", note: "Gate" }] });
    const input = { operation: "close", workspaceId: stage.workspaceId, expectedRevision: 1, ...fields };
    assert.deepEqual(validateToolArguments(tool.parameters, input), [], label);
    const context = { ...testContext(), sessionId: SESSION, toolCallId: "close" };
    const first = await tool.handler(input, context);
    assert.equal(first.status, "completed", label + first.content);
    const receipt = JSON.parse(first.content);
    assert.equal(receipt.lifecycle, "closed", label);
    assert.deepEqual(receipt.parentProject, { workspaceId: parent.workspaceId, revision, milestoneProgress: progress,
      unfinishedMilestones: label === "milestone only" ? ["ms_2: Verify"] : ["ms_1: Survey", "ms_2: Verify"] }, label);
    assert.deepEqual(JSON.parse((await tool.handler(input, context)).content), receipt, label);
    const saved = await store.get(SESSION, parent.workspaceId);
    assert.equal(saved?.revision, revision, label);
    assert.deepEqual(saved?.anchors?.map(anchor => anchor.label), labels, label);
    assert.equal(saved?.anchors?.find(anchor => anchor.label === "finish")?.note, label === "promote saved anchors" ? "Gate" : undefined, label);
    assert.deepEqual(saved?.findings.map(f => f.statement), label === "explicit facts" ? ["Gate open"] : [], label);
    assert.deepEqual(saved?.constraints.map(c => c.text), label === "explicit facts" ? ["Observe once"] : [], label);
  }
});

test("retrying a stage close after a failed stage write applies the parent update once", async () => {
  const backing = createInMemoryWorkingContextPersistence();
  let interrupt = true;
  const { store, limits } = createTestStore({ persistence: { ...backing, async save(sessionId, record) {
    if (interrupt && record.workspace.lifecycle === "closed") {
      interrupt = false;
      throw new Error("Stage write interrupted");
    }
    await backing.save(sessionId, record);
  } } });
  const parent = await store.create({ sessionId: SESSION, horizon: "project", select: false });
  const stage = await store.create({ sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId });
  const [tool] = createWorkspaceTools({ store, limits });
  const input = { operation: "close", workspaceId: stage.workspaceId, expectedRevision: 1, summary: "Checked",
    promoteToParent: true, addConstraints: [{ text: "Keep route marked", revisitWhen: "Route changes" }] };
  const context = { ...testContext(), sessionId: SESSION, toolCallId: "retry_close" };
  assert.equal((await tool.handler(input, context)).status, "failed");
  const written = await store.get(SESSION, parent.workspaceId);
  assert.deepEqual(written?.constraints.map(item => item.text), ["Keep route marked"]);
  assert.deepEqual(await store.get(SESSION, stage.workspaceId), stage);
  const replay = await tool.handler(input, context);
  assert.equal(replay.status, "completed", replay.content);
  assert.deepEqual(JSON.parse(replay.content).parentProject, { workspaceId: parent.workspaceId, revision: 2 });
  assert.deepEqual(await store.get(SESSION, parent.workspaceId), written);
  assert.equal((await store.get(SESSION, stage.workspaceId))?.lifecycle, "closed");
});

test("invalid cross-horizon close requests preserve both revisions and selection", async () => {
  const { store, limits } = createTestStore({ limits: { maxConstraints: 1 } });
  const [tool] = createWorkspaceTools({ store, limits });
  const parent = await store.create({ sessionId: SESSION, select: false, horizon: "project", milestones: ["Survey"] });
  const stage = await store.create({ sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId, checklist: ["Measure"] });
  const context = { ...testContext(), sessionId: SESSION, toolCallId: "rejected" };
  const input = { operation: "close", workspaceId: stage.workspaceId, expectedRevision: 1 };
  const milestoneOps = [{ op: "mark_done", id: "ms_1" }];
  for (const [label, fields, error] of [
    ["missing opt-in", { anchors: [] }, "invalid_request"],
    ["invalid opt-in", { promoteToParent: "true" }, "invalid_request"],
    ["promotion on update", { operation: "update", lifecycle: "closed", promoteToParent: true, addConstraints: [{ text: "Parent only" }] }, "invalid_request"],
    ["invalid stage operation", { milestoneOps, checklistOps: [{ op: "mark_done", id: "missing" }] }, "invalid_request"],
    ["invalid milestone", { milestoneOps: [{ op: "mark_done", id: "missing" }] }, "invalid_request"],
    ["stage budget", { milestoneOps, summary: "s".repeat(limits.maxSummaryChars + 1) }, "budget_exceeded"],
    ["missing project revisit condition", { promoteToParent: true, addConstraints: [{ text: "A" }] }, "invalid_request"],
    ["parent budget", { promoteToParent: true, addConstraints: [{ text: "A", revisitWhen: "A ends" }, { text: "B", revisitWhen: "B ends" }] }, "budget_exceeded"],
    ["stale stage revision", { expectedRevision: 2, milestoneOps }, "revision_conflict"],
    ["project target", { workspaceId: parent.workspaceId, promoteToParent: true }, "invalid_request"],
  ] as const) {
    const result = await tool.handler({ ...input, ...fields }, context);
    assert.equal(result.metadata?.errorCode, error, label + result.content);
    assert.deepEqual(await store.getActive(SESSION), stage, label);
    assert.deepEqual(await store.get(SESSION, parent.workspaceId), parent, label);
  }
  await store.setLifecycle({ ...updateOf(1, "close_parent"), workspaceId: parent.workspaceId, lifecycle: "closed" });
  const result = await tool.handler({ ...input, milestoneOps }, context);
  assert.match(result.content, /require a stage linked to an open project parentWorkspaceId/);
  assert.deepEqual(await store.getActive(SESSION), stage);
  const ordinary = await tool.handler(input, context);
  assert.equal(ordinary.status, "completed");
  assert.equal(JSON.parse(ordinary.content).parentProject, undefined);
});

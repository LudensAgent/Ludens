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
    addConstraints: [{ text: "New limit", appliesWhen: "Supply is scarce", revisitWhen: "Supply increases" }],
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
    ["explicit facts", { promoteToParent: true, anchors: [], addFindings: [{ kind: "extracted", statement: "Gate open" }] }, ["start"], 2, "0/2 done"],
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
    promoteToParent: true, addFindings: [{ kind: "extracted", statement: "Keep route marked" }] };
  const context = { ...testContext(), sessionId: SESSION, toolCallId: "retry_close" };
  assert.equal((await tool.handler(input, context)).status, "failed");
  const written = await store.get(SESSION, parent.workspaceId);
  assert.deepEqual(written?.findings.map(item => item.statement), ["Keep route marked"]);
  assert.deepEqual(await store.get(SESSION, stage.workspaceId), stage);
  const replay = await tool.handler(input, context);
  assert.equal(replay.status, "completed", replay.content);
  assert.deepEqual(JSON.parse(replay.content).parentProject, { workspaceId: parent.workspaceId, revision: 2 });
  assert.deepEqual(await store.get(SESSION, parent.workspaceId), written);
  assert.equal((await store.get(SESSION, stage.workspaceId))?.lifecycle, "closed");
});

test("invalid cross-horizon close requests preserve both revisions and selection", async () => {
  const { store, limits } = createTestStore({ limits: { maxFindings: 1 } });
  const [tool] = createWorkspaceTools({ store, limits });
  const parent = await store.create({ sessionId: SESSION, select: false, horizon: "project", milestones: ["Survey"] });
  const stage = await store.create({ sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId, checklist: ["Measure"] });
  const context = { ...testContext(), sessionId: SESSION, toolCallId: "rejected" };
  const input = { operation: "close", workspaceId: stage.workspaceId, expectedRevision: 1 };
  const milestoneOps = [{ op: "mark_done", id: "ms_1" }];
  for (const [label, fields, error] of [
    ["missing opt-in", { anchors: [] }, "invalid_request"],
    ["invalid opt-in", { promoteToParent: "true" }, "invalid_request"],
    ["promotion on update", { operation: "update", lifecycle: "closed", promoteToParent: true, addFindings: [{ kind: "extracted", statement: "Parent only" }] }, "invalid_request"],
    ["invalid stage operation", { milestoneOps, checklistOps: [{ op: "mark_done", id: "missing" }] }, "invalid_request"],
    ["invalid milestone", { milestoneOps: [{ op: "mark_done", id: "missing" }] }, "invalid_request"],
    ["stage budget", { milestoneOps, summary: "s".repeat(limits.maxSummaryChars + 1) }, "budget_exceeded"],
    ["disabled agent addConstraints on close", { promoteToParent: true, addConstraints: [{ text: "A", appliesWhen: "X", revisitWhen: "Y" }] }, "invalid_request"],
    ["parent statement budget", { promoteToParent: true, addFindings: [
      { kind: "extracted", statement: "A".repeat(limits.maxStatementChars + 1) },
    ] }, "budget_exceeded"],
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

test("project promotion rotates oldest anchors and findings at capacity and invokes archive hook", async () => {
  const { store, limits } = createTestStore({ limits: { maxFindings: 2 } });
  const archived: Array<{
    readonly stageWorkspaceId: string;
    readonly parentWorkspaceId: string;
    readonly anchorLabels: readonly string[];
    readonly findingStatements: readonly string[];
  }> = [];
  const [tool] = createWorkspaceTools({
    store,
    limits,
    onPromoteToParent: (event) => {
      archived.push({
        stageWorkspaceId: event.stageWorkspaceId,
        parentWorkspaceId: event.parentWorkspaceId,
        anchorLabels: event.anchors.map((a) => a.label),
        findingStatements: event.findings.map((f) => f.statement),
      });
    },
  });
  const seedAnchors = Array.from({ length: 12 }, (_, idx) => ({
    label: `Seed ${idx + 1}`,
    location: `(${idx}, 64, 0)`,
    space: "overworld",
  }));
  const parent = await store.create({
    sessionId: SESSION,
    select: false,
    horizon: "project",
    milestones: ["Reach nether"],
    anchors: seedAnchors,
  });
  await store.update({
    sessionId: SESSION,
    workspaceId: parent.workspaceId,
    expectedRevision: parent.revision,
    operationId: "seed_findings",
    addFindings: [
      { kind: "extracted", statement: "Old finding 1" },
      { kind: "extracted", statement: "Old finding 2" },
    ],
  });
  const stage = await store.create({
    sessionId: SESSION,
    horizon: "stage",
    parentWorkspaceId: parent.workspaceId,
    checklist: ["Scout"],
    anchors: [
      { label: "New gate", location: "(10, 78, -12)", space: "the_nether" },
      { label: "West ridge", location: "(-80, 75, 10)", space: "the_nether" },
    ],
  });
  const closed = await tool.handler(
    {
      operation: "close",
      workspaceId: stage.workspaceId,
      promoteToParent: true,
      addFindings: [
        { kind: "extracted", statement: "New finding 3" },
        { kind: "inferred", statement: "New finding 4" },
      ],
    },
    { ...testContext(), sessionId: SESSION, toolCallId: "promote_full" }
  );
  assert.equal(closed.status, "completed", closed.content);
  const updatedParent = await store.get(SESSION, parent.workspaceId);
  assert.equal(updatedParent?.anchors?.length, 12);
  assert.deepEqual(
    updatedParent?.anchors?.slice(-2).map((a) => a.label),
    ["New gate", "West ridge"]
  );
  assert.equal(updatedParent?.anchors?.[0]?.label, "Seed 3");
  assert.deepEqual(
    updatedParent?.findings.map((f) => f.statement),
    ["New finding 3", "New finding 4"]
  );
  assert.deepEqual(archived, [
    {
      stageWorkspaceId: stage.workspaceId,
      parentWorkspaceId: parent.workspaceId,
      anchorLabels: ["New gate", "West ridge"],
      findingStatements: ["New finding 3", "New finding 4"],
    },
  ]);
});

test("removeFindingIds on update and parent retirement via removeAnchorIds/removeFindingIds/removeConstraintIds on close", async () => {
  const { store, limits } = createTestStore();
  const [tool] = createWorkspaceTools({ store, limits });
  const schemaProps = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
  assert.match(schemaProps.removeAnchorIds?.description ?? "", /Retire disproven/);
  assert.match(schemaProps.removeFindingIds?.description ?? "", /Retire disproven/);
  assert.match(schemaProps.removeConstraintIds?.description ?? "", /parent promotion on close/);

  const parent = await store.create({
    sessionId: SESSION,
    horizon: "project",
    select: false,
    anchors: [
      { label: "real portal", location: "(132,-18,206)", space: "overworld" },
      { label: "disproven obsidian", location: "(120,56,141)", space: "overworld", note: "unverified" },
    ],
    constraints: [
      { text: "Keep real guard", appliesWhen: "active hazard", revisitWhen: "hazard gone" },
      { text: "Stale guard", appliesWhen: "old area", revisitWhen: "disproven" },
    ],
  });
  const parentWithFindings = await store.update({
    sessionId: SESSION,
    workspaceId: parent.workspaceId,
    expectedRevision: parent.revision,
    operationId: "seed_findings",
    addFindings: [
      { statement: "Verified shaft route", kind: "extracted" },
      { statement: "Wrong portal assumption", kind: "inferred" },
    ],
  });
  const badAnchorId = parentWithFindings.anchors![1]!.id;
  const badFindingId = parentWithFindings.findings[1]!.id;
  const badConstraintId = parentWithFindings.constraints[1]!.id;

  // Direct update retirement via removeFindingIds (and invalid empty array rejection)
  const badEmpty = await tool.handler(
    { operation: "update", workspaceId: parent.workspaceId, expectedRevision: parentWithFindings.revision, removeFindingIds: [] },
    { ...testContext(), sessionId: SESSION, toolCallId: "empty_remove_finding" },
  );
  assert.equal(badEmpty.status, "failed");
  assert.equal(badEmpty.metadata?.errorCode, "invalid_request");

  const stage = await store.create({
    sessionId: SESSION,
    horizon: "stage",
    parentWorkspaceId: parent.workspaceId,
    checklist: ["Verify site"],
  });

  // Closing without promoteToParent: true must reject parent retirement fields without mutating parent
  for (const [label, field] of [
    ["removeAnchorIds without promote", { removeAnchorIds: [badAnchorId] }],
    ["removeFindingIds without promote", { removeFindingIds: [badFindingId] }],
    ["removeConstraintIds without promote", { removeConstraintIds: [badConstraintId] }],
  ] as const) {
    const res = await tool.handler(
      { operation: "close", workspaceId: stage.workspaceId, expectedRevision: stage.revision, ...field },
      { ...testContext(), sessionId: SESSION, toolCallId: `reject_${label}` },
    );
    assert.equal(res.status, "failed", label);
    assert.equal(res.metadata?.errorCode, "invalid_request", label);
  }
  assert.equal((await store.get(SESSION, parent.workspaceId))?.revision, parentWithFindings.revision);

  // Closing with promoteToParent: true atomically retires disproven anchor, finding, and constraint from parent
  const closeRes = await tool.handler(
    {
      operation: "close",
      workspaceId: stage.workspaceId,
      expectedRevision: stage.revision,
      summary: "Disproved obsidian site",
      promoteToParent: true,
      removeAnchorIds: [badAnchorId, "unknown_anc"],
      removeFindingIds: [badFindingId, "unknown_wf"],
      removeConstraintIds: [badConstraintId, "unknown_wc"],
    },
    { ...testContext(), sessionId: SESSION, toolCallId: "close_clean_parent" },
  );
  assert.equal(closeRes.status, "completed", closeRes.content);
  const updatedParent = await store.get(SESSION, parent.workspaceId);
  assert.deepEqual(updatedParent?.anchors?.map((a) => a.label), ["real portal"]);
  assert.deepEqual(updatedParent?.findings.map((f) => f.statement), ["Verified shaft route"]);
  assert.deepEqual(updatedParent?.constraints.map((c) => c.text), ["Keep real guard"]);
});

test("context__workspace exposes configured resourceMetrics keys and units in needs schema", () => {
  const { store, limits } = createTestStore();
  const [plainTool] = createWorkspaceTools({ store, limits });
  const plainNeeds = (plainTool.parameters as {
    properties: { needs: { items: { properties: { resource: { description?: string } } } } };
  }).properties.needs;
  assert.equal(plainNeeds.items.properties.resource.description, undefined);

  const [metricTool] = createWorkspaceTools({
    store,
    limits,
    resourceMetrics: {
      energy: { unit: "MJ", perUnit: { cell: 5 } },
      reserve: { perUnit: { pack: 2 } },
    },
  });
  const metricNeeds = (metricTool.parameters as {
    properties: { needs: { items: { properties: { resource: { description?: string } } } } };
  }).properties.needs;
  assert.equal(
    metricNeeds.items.properties.resource.description,
    "Exact item ID, or one of the aggregate resource metric keys: energy (unit: MJ), reserve."
  );
});

test("same-Run stage create after closing a stage in fast mode is deferred so next turn escalates to deliberate", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly mode: "fast" | "deliberate";
    readonly deferPolicy: boolean;
    readonly closeVia: "close" | "update";
    readonly createRunId: string;
    readonly createArgs: Record<string, unknown>;
    readonly expectCloseHint: boolean;
    readonly expectCreateStatus: "completed" | "failed";
  }> = [
    {
      label: "fast mode blocks same-Run stage create after operation:close",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      createRunId: "run_1",
      createArgs: { operation: "create", horizon: "stage", goal: "Next step" },
      expectCloseHint: true,
      expectCreateStatus: "failed",
    },
    {
      label: "fast mode blocks same-Run stage create after update lifecycle:closed",
      mode: "fast",
      deferPolicy: true,
      closeVia: "update",
      createRunId: "run_1",
      createArgs: { operation: "create", horizon: "stage", goal: "Next step" },
      expectCloseHint: true,
      expectCreateStatus: "failed",
    },
    {
      label: "fast mode allows subsequent Run to create stage even if still fast (no deadlock)",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      createRunId: "run_2",
      createArgs: { operation: "create", horizon: "stage", goal: "Next step" },
      expectCloseHint: true,
      expectCreateStatus: "completed",
    },
    {
      label: "deliberate mode allows same-Run close -> create without deferral hint",
      mode: "deliberate",
      deferPolicy: true,
      closeVia: "close",
      createRunId: "run_1",
      createArgs: { operation: "create", horizon: "stage", goal: "Planned stage" },
      expectCloseHint: false,
      expectCreateStatus: "completed",
    },
    {
      label: "emergency (deferPolicy=false) allows same-Run close -> create in fast mode",
      mode: "fast",
      deferPolicy: false,
      closeVia: "close",
      createRunId: "run_1",
      createArgs: { operation: "create", horizon: "stage", goal: "Emergency shelter" },
      expectCloseHint: false,
      expectCreateStatus: "completed",
    },
    {
      label: "survival_urgent stage create is exempt even in fast mode",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      createRunId: "run_1",
      createArgs: {
        operation: "create",
        horizon: "stage",
        goal: "Escape hazard",
        switchKind: "survival_urgent",
        switchReason: "Acute threat",
      },
      expectCloseHint: true,
      expectCreateStatus: "completed",
    },
    {
      label: "project workspace create is exempt even in fast mode",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      createRunId: "run_1",
      createArgs: { operation: "create", horizon: "project", goal: "Long-term plan" },
      expectCloseHint: true,
      expectCreateStatus: "completed",
    },
    {
      label: "background stage create (select:false) is exempt even in fast mode",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      createRunId: "run_1",
      createArgs: { operation: "create", horizon: "stage", select: false, goal: "Queued idea" },
      expectCloseHint: true,
      expectCreateStatus: "completed",
    },
  ];

  for (const c of cases) {
    const { store, limits } = createTestStore();
    const [tool] = createWorkspaceTools({
      store,
      limits,
      currentFacts: () => ({ reasoningMode: c.mode }),
      deferSameRunStageCreate: () => c.deferPolicy,
    });
    const stage = await store.create({
      sessionId: SESSION,
      horizon: "stage",
      checklist: ["Finish work"],
    });
    const closeArgs =
      c.closeVia === "close"
        ? { operation: "close", workspaceId: stage.workspaceId, expectedRevision: stage.revision, summary: "Done" }
        : { operation: "update", workspaceId: stage.workspaceId, expectedRevision: stage.revision, lifecycle: "closed" };
    const closeRes = await tool.handler(closeArgs, {
      ...testContext(),
      sessionId: SESSION,
      runId: "run_1",
      toolCallId: "close_call",
    });
    assert.equal(closeRes.status, "completed", `${c.label}: close`);
    const closeReceipt = JSON.parse(closeRes.content);
    assert.equal(
      closeReceipt.nextTurnEscalation,
      c.expectCloseHint ? "deliberate" : undefined,
      `${c.label}: close receipt nextTurnEscalation`
    );
    if (c.expectCloseHint) {
      assert.match(closeReceipt.nextStepHint ?? "", /deliberate/i, `${c.label}: close receipt hint`);
    } else {
      assert.equal(closeReceipt.nextStepHint, undefined, `${c.label}: no hint expected`);
    }

    const beforeCount = (await store.list(SESSION)).length;
    const createRes = await tool.handler(c.createArgs, {
      ...testContext(),
      sessionId: SESSION,
      runId: c.createRunId,
      toolCallId: "create_call",
    });
    assert.equal(createRes.status, c.expectCreateStatus, `${c.label}: create status (${createRes.content})`);
    if (c.expectCreateStatus === "failed") {
      assert.equal(createRes.metadata?.errorCode, "invalid_request", `${c.label}: errorCode`);
      assert.match(createRes.content, /deliberate/i, `${c.label}: deferral message`);
      assert.equal((await store.list(SESSION)).length, beforeCount, `${c.label}: no stage created`);
    } else {
      assert.equal((await store.list(SESSION)).length, beforeCount + 1, `${c.label}: stage created`);
    }
  }
});

test("fast mode defers unfinished stage close and cross-Run stage create until deliberate planning", async () => {
  type CloseCase = {
    readonly label: string;
    readonly mode: "fast" | "deliberate";
    readonly deferPolicy: boolean;
    readonly closeVia: "close" | "update";
    readonly checklist: readonly string[];
    readonly checklistOps?: readonly Record<string, unknown>[];
    readonly revisionReason?: string;
    readonly switchKind?: string;
    readonly expectStatus: "completed" | "failed";
    readonly expectDeferredHook: boolean;
  };
  const closeCases: readonly CloseCase[] = [
    {
      label: "fast mode defers close when checklist still has active/pending items",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      checklist: ["Step 1", "Step 2"],
      expectStatus: "failed",
      expectDeferredHook: true,
    },
    {
      label: "fast mode defers update lifecycle:closed when checklist is unfinished",
      mode: "fast",
      deferPolicy: true,
      closeVia: "update",
      checklist: ["Step 1"],
      expectStatus: "failed",
      expectDeferredHook: true,
    },
    {
      label: "fast mode defers close when checklistOps drops open item instead of completing it",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      checklist: ["Step 1"],
      checklistOps: [{ op: "drop", id: "chk_1", note: "Skip" }],
      revisionReason: "Dropping step",
      expectStatus: "failed",
      expectDeferredHook: true,
    },
    {
      label: "fast mode defers close when checklistOps marks item blocked",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      checklist: ["Step 1"],
      checklistOps: [{ op: "mark_blocked", id: "chk_1", note: "Blocked" }],
      expectStatus: "failed",
      expectDeferredHook: true,
    },
    {
      label: "fast mode allows close when checklistOps marks all items done",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      checklist: ["Step 1"],
      checklistOps: [{ op: "mark_done", id: "chk_1", evidence: "Verified" }],
      expectStatus: "completed",
      expectDeferredHook: false,
    },
    {
      label: "fast mode allows close when stage has no checklist",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      checklist: [],
      expectStatus: "completed",
      expectDeferredHook: false,
    },
    {
      label: "deliberate mode allows closing unfinished stage directly",
      mode: "deliberate",
      deferPolicy: true,
      closeVia: "close",
      checklist: ["Step 1", "Step 2"],
      expectStatus: "completed",
      expectDeferredHook: false,
    },
    {
      label: "emergency (deferPolicy=false) allows fast close of unfinished stage",
      mode: "fast",
      deferPolicy: false,
      closeVia: "close",
      checklist: ["Step 1"],
      expectStatus: "completed",
      expectDeferredHook: false,
    },
    {
      label: "survival_urgent switchKind allows fast close of unfinished stage",
      mode: "fast",
      deferPolicy: true,
      closeVia: "close",
      checklist: ["Step 1"],
      switchKind: "survival_urgent",
      expectStatus: "completed",
      expectDeferredHook: false,
    },
  ];

  for (const c of closeCases) {
    const { store, limits } = createTestStore();
    const deferred: Array<{ kind: "close" | "create"; workspaceId?: string }> = [];
    let currentMode: "fast" | "deliberate" = c.mode;
    const [tool] = createWorkspaceTools({
      store,
      limits,
      currentFacts: () => ({ reasoningMode: currentMode }),
      deferSameRunStageCreate: () => c.deferPolicy,
      deferFastUnfinishedStageClose: () => c.deferPolicy,
      onFastStageBoundaryDeferred: (_ctx, kind, workspaceId) => {
        deferred.push({ kind, workspaceId });
      },
    });
    const stage = await store.create({
      sessionId: SESSION,
      horizon: "stage",
      checklist: [...c.checklist],
    });
    const closeArgs =
      c.closeVia === "close"
        ? {
            operation: "close",
            workspaceId: stage.workspaceId,
            expectedRevision: stage.revision,
            summary: "Closing",
            ...(c.checklistOps === undefined ? {} : { checklistOps: c.checklistOps }),
            ...(c.revisionReason === undefined ? {} : { revisionReason: c.revisionReason }),
            ...(c.switchKind === undefined ? {} : { switchKind: c.switchKind }),
          }
        : {
            operation: "update",
            workspaceId: stage.workspaceId,
            expectedRevision: stage.revision,
            lifecycle: "closed",
            ...(c.checklistOps === undefined ? {} : { checklistOps: c.checklistOps }),
            ...(c.revisionReason === undefined ? {} : { revisionReason: c.revisionReason }),
            ...(c.switchKind === undefined ? {} : { switchKind: c.switchKind }),
          };
    const res = await tool.handler(closeArgs, {
      ...testContext(),
      sessionId: SESSION,
      runId: "run_1",
      toolCallId: "close_call",
    });
    assert.equal(res.status, c.expectStatus, `${c.label}: status (${res.content})`);
    assert.equal(deferred.length, c.expectDeferredHook ? 1 : 0, `${c.label}: deferred hook count`);
    if (c.expectStatus === "failed") {
      assert.equal(deferred[0]?.kind, "close", `${c.label}: deferred kind`);
      assert.equal(deferred[0]?.workspaceId, stage.workspaceId, `${c.label}: deferred workspaceId`);
      assert.equal((await store.get(SESSION, stage.workspaceId))?.lifecycle, "open", `${c.label}: remains open`);
      // Retry within same fast Run stays blocked; a later fast Run avoids deadlock if deliberate is suppressed.
      const sameRunRetry = await tool.handler(closeArgs, {
        ...testContext(),
        sessionId: SESSION,
        runId: "run_1",
        toolCallId: "close_retry_same_run",
      });
      assert.equal(sameRunRetry.status, "failed", `${c.label}: same-run retry remains deferred`);
      const nextFastRun = await tool.handler(closeArgs, {
        ...testContext(),
        sessionId: SESSION,
        runId: "run_2",
        toolCallId: "close_next_fast_run",
      });
      assert.equal(nextFastRun.status, "completed", `${c.label}: later fast Run avoids deadlock`);
    }
  }

  // Cross-Run fast stage create is blocked while hasPendingStageBoundary is true,
  // or when no active stage exists under an open project, and clears once deliberate runs.
  const { store, limits } = createTestStore();
  let mode: "fast" | "deliberate" = "fast";
  let pendingBoundary = true;
  const deferredKinds: string[] = [];
  const [tool] = createWorkspaceTools({
    store,
    limits,
    currentFacts: () => ({ reasoningMode: mode }),
    deferSameRunStageCreate: () => true,
    hasPendingStageBoundary: () => pendingBoundary,
    onFastStageBoundaryDeferred: (_ctx, kind) => {
      deferredKinds.push(kind);
    },
  });
  const project = await store.create({
    sessionId: SESSION,
    horizon: "project",
    goal: "Long-term objective",
    select: false,
  });

  // Case A: pending boundary blocks cross-Run fast create on run_2.
  const blockedPending = await tool.handler(
    { operation: "create", horizon: "stage", parentWorkspaceId: project.workspaceId, goal: "Rushed stage" },
    { ...testContext(), sessionId: SESSION, runId: "run_2", toolCallId: "c1" },
  );
  assert.equal(blockedPending.status, "failed", "pending boundary blocks cross-Run fast create");
  assert.deepEqual(deferredKinds, ["create"]);

  // Deliberate resets deferral state and succeeds cleanly.
  mode = "deliberate";
  pendingBoundary = false;
  const delibCreate = await tool.handler(
    { operation: "create", horizon: "stage", parentWorkspaceId: project.workspaceId, goal: "Deliberate stage" },
    { ...testContext(), sessionId: SESSION, runId: "run_3", toolCallId: "c2" },
  );
  assert.equal(delibCreate.status, "completed", "deliberate create succeeds");
  const created = JSON.parse(delibCreate.content) as { workspaceId: string; revision: number };
  await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: created.workspaceId,
    expectedRevision: created.revision,
    operationId: "close-delib",
    lifecycle: "closed",
  });

  // Case B: no active stage + open project + pendingBoundary=false still defers ONCE in fast mode.
  mode = "fast";
  pendingBoundary = false;
  const blockedNoStage = await tool.handler(
    { operation: "create", horizon: "stage", parentWorkspaceId: project.workspaceId, goal: "Stale agenda stage" },
    { ...testContext(), sessionId: SESSION, runId: "run_4", toolCallId: "c3" },
  );
  assert.equal(blockedNoStage.status, "failed", "fast create with no active stage under open project defers once");
  assert.match(blockedNoStage.content, /deliberate/i);
  assert.deepEqual(deferredKinds, ["create", "create"]);

  // Anti-deadlock: if deliberate cannot run on run_5, run_5 can proceed.
  const fallbackFast = await tool.handler(
    { operation: "create", horizon: "stage", parentWorkspaceId: project.workspaceId, goal: "Fallback stage" },
    { ...testContext(), sessionId: SESSION, runId: "run_5", toolCallId: "c4" },
  );
  assert.equal(fallbackFast.status, "completed", "subsequent fast run after prior deferral avoids deadlock");
});

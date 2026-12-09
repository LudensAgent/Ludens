import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createFileWorkingContextPersistence,
  type StoredWorkingContextRecord,
  type WorkingContextApproachInput,
} from "@ludensagent/core/context-state";
import { createTestStore, expectWorkspaceError, SESSION, updateOf } from "./workspace-test-helpers.ts";

test("projects record the declared approach and its milestone across reads", async () => {
  const { store } = createTestStore();
  const project = await store.create({
    sessionId: SESSION, horizon: "project", milestones: ["Reach the marker"],
    approach: {
      summary: "  Follow the boundary  ", targetMilestoneId: "ms_1",
      expectedStages: 2, revisitWhen: "  The route closes  ",
    },
  });
  const expected = {
    id: "app_1", declaredAt: 1001, summary: "Follow the boundary",
    targetMilestoneId: "ms_1", expectedStages: 2, revisitWhen: "The route closes",
  };
  assert.deepEqual(project.approach, expected);
  assert.deepEqual((await store.get(SESSION, project.workspaceId))?.approach, expected);
});

test("reaffirm, replace, and clear preserve revision and operation ID semantics", async () => {
  const { store } = createTestStore();
  const declaration = {
    summary: "Observe from the ridge", targetMilestoneId: "ms_1", expectedStages: 3, revisitWhen: "Visibility changes",
  };
  await store.create({ sessionId: SESSION, horizon: "project", milestones: ["Map the area"], approach: declaration });
  await expectWorkspaceError(store.update(updateOf(9, "stale", { setApproach: null })), "revision_conflict");
  for (const [revision, operation, change, expected] of [
    [1, "confirm", { reaffirmApproach: true }, { ...declaration, id: "app_1", declaredAt: 1001, reaffirmedAt: 1002 }],
    [2, "replace", { setApproach: { summary: "  Observe from below  " } }, { summary: "Observe from below", id: "app_2", declaredAt: 1003 }],
    [3, "clear", { setApproach: null }, undefined],
    [4, "declare", { setApproach: { summary: "Trace the boundary" } }, { summary: "Trace the boundary", id: "app_3", declaredAt: 1005 }],
  ] as const) {
    const input = updateOf(revision, operation, change);
    const updated = await store.update(input);
    assert.equal(updated.revision, revision + 1, operation);
    assert.deepEqual(updated.approach, expected, operation);
    assert.deepEqual(await store.update(input), updated, `retry ${operation}`);
    assert.deepEqual(await store.get(SESSION, "ws_1"), updated, `read ${operation}`);
  }
  const lateRetry = await store.update(updateOf(3, "clear", { setApproach: null }));
  assert.equal(lateRetry.revision, 5);
  assert.equal(lateRetry.approach?.id, "app_3");
});

test("legacy JSON, restarts and session carry-over retain active declarations and retired IDs", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-project-approach-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const persistence = createFileWorkingContextPersistence({ dataDir });
  await persistence.save(SESSION, {
    formatVersion: 1, operations: [],
    workspace: {
      sessionId: SESSION, workspaceId: "ws_1", revision: 7, horizon: "project", lifecycle: "open",
      summary: "Existing project", createdAt: 5, updatedAt: 12, findings: [], constraints: [],
      uncertainties: [], conflicts: [], pendingQueries: [], decisionRefs: [], evidenceRefs: [], artifactRefs: [],
    },
  });
  const { store } = createTestStore({ persistence });
  assert.equal((await store.get(SESSION, "ws_1"))?.revision, 7);
  await store.update(updateOf(7, "first", { setApproach: { summary: "Survey" } }));
  const active = await store.update(updateOf(8, "confirm", { reaffirmApproach: true }));
  const restart = () => createTestStore({
    persistence: createFileWorkingContextPersistence({ dataDir }), limits: { maxOperations: 1 },
  }).store;
  const reopened = restart();
  assert.deepEqual(await reopened.update(updateOf(8, "confirm", { reaffirmApproach: true })), active);
  assert.equal(await reopened.carryOverSession?.(SESSION, "ses_2"), 1);
  assert.deepEqual((await restart().get("ses_2", "ws_1"))?.approach, active.approach);
  await reopened.update(updateOf(9, "clear", { sessionId: "ses_2", setApproach: null }));
  await reopened.update(updateOf(10, "edit", { sessionId: "ses_2", summary: "Continued project" }));
  const cleared = restart();
  assert.equal(await cleared.carryOverSession?.("ses_2", "ses_3"), 1);
  const second = await restart().update(updateOf(11, "second", { sessionId: "ses_3", setApproach: { summary: "Survey" } }));
  assert.equal(second.approach?.id, "app_2");
  const other = await reopened.create({ sessionId: "ses_3", horizon: "project", approach: { summary: "Survey" } });
  assert.equal(other.approach?.id, "app_1");
});

test("approach fields are project-only and a reaffirmation requires one existing declaration", async () => {
  const approach = { summary: "Observe the marker" };
  const projectOnly = { code: "invalid_request", message: "approach is only supported on horizon:'project' workspaces" };
  for (const horizon of ["stage", undefined] as const) {
    const { store } = createTestStore();
    await assert.rejects(store.create({ sessionId: SESSION, horizon, approach }), projectOnly, `create ${horizon}`);
    const original = await store.create({ sessionId: SESSION, horizon });
    for (const change of [{ setApproach: approach }, { setApproach: null }, { reaffirmApproach: true }, { reaffirmApproach: false }]) {
      await assert.rejects(store.update(updateOf(1, "invalid", change)), projectOnly, `${horizon} ${JSON.stringify(change)}`);
    }
    assert.deepEqual(await store.get(SESSION, original.workspaceId), original);
  }
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION, horizon: "project" });
  await expectWorkspaceError(store.update(updateOf(1, "malformed", { reaffirmApproach: 1 as never })), "invalid_request", "non-boolean reaffirmation");
  await expectWorkspaceError(store.update(updateOf(1, "missing", { reaffirmApproach: true })), "invalid_request");
  const declared = await store.update(updateOf(1, "declare", { setApproach: approach, reaffirmApproach: false }));
  for (const setApproach of [null, approach]) {
    await expectWorkspaceError(store.update(updateOf(2, "both", { setApproach, reaffirmApproach: true })), "invalid_request");
  }
  assert.deepEqual(await store.get(SESSION, "ws_1"), declared);
});

test("new declarations validate trimmed text, positive stage estimates, and project milestone IDs", async () => {
  const { store } = createTestStore();
  const original = await store.create({ sessionId: SESSION, horizon: "project", milestones: ["First"] });
  const invalid: [string, WorkingContextApproachInput][] = [
    ["blank summary", { summary: " \t " }], ["long summary", { summary: "s".repeat(241) }],
    ["blank revisit", { summary: "s", revisitWhen: " \n " }], ["long revisit", { summary: "s", revisitWhen: "r".repeat(241) }],
    ["zero stages", { summary: "s", expectedStages: 0 }], ["fractional stages", { summary: "s", expectedStages: 1.5 }],
    ["negative stages", { summary: "s", expectedStages: -2 }],
    ["empty target", { summary: "s", targetMilestoneId: "" }], ["unknown target", { summary: "s", targetMilestoneId: "ms_2" }],
  ];
  for (const [label, approach] of invalid) {
    await expectWorkspaceError(store.create({ sessionId: SESSION, horizon: "project", milestones: ["First"], approach }), "invalid_request", `create ${label}`);
    await expectWorkspaceError(store.update(updateOf(1, label, { setApproach: approach })), "invalid_request", `update ${label}`);
  }
  assert.deepEqual(await store.getActive(SESSION), original);
  const summary = "s".repeat(240);
  const revisitWhen = "r".repeat(240);
  const updated = await store.update(updateOf(1, "at-limit", {
    setApproach: { summary: ` ${summary} `, revisitWhen: `\t${revisitWhen} `, expectedStages: 1 },
  }));
  assert.equal(updated.approach?.summary, summary);
  assert.equal(updated.approach?.revisitWhen, revisitWhen);
  assert.equal(updated.approach?.id, "app_1");
});

test("target validation uses the completed milestone operations and preserves historical targets", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION, horizon: "project" });
  const approach = { summary: "Map the ridge", targetMilestoneId: "ms_1" };
  const created = await store.update(updateOf(1, "add", {
    milestoneOps: [{ op: "add", title: "Survey" }], setApproach: approach,
  }));
  assert.equal(created.approach?.targetMilestoneId, "ms_1");
  const drop = updateOf(2, "drop", { milestoneOps: [{ op: "drop", id: "ms_1" }], revisionReason: "Survey ended" });
  await expectWorkspaceError(store.update({ ...drop, setApproach: approach }), "invalid_request", "target dropped in the same update");
  assert.deepEqual(await store.get(SESSION, "ws_1"), created);
  const dropped = await store.update(drop);
  assert.equal(dropped.milestones?.[0]?.status, "dropped");
  assert.deepEqual((await store.get(SESSION, "ws_1"))?.approach, created.approach);
  await expectWorkspaceError(store.update(updateOf(3, "use-dropped", { setApproach: approach })), "invalid_request", "previously dropped target");
  const second = await store.update(updateOf(3, "second", {
    milestoneOps: [{ op: "add", title: "Record measurements" }, { op: "mark_done", id: "ms_2" }],
    setApproach: { summary: "Review the measurements", targetMilestoneId: "ms_2" },
  }));
  assert.equal(second.approach?.id, "app_2");
  assert.equal(second.approach?.targetMilestoneId, "ms_2");
});

test("stored declarations validate their metadata and support a missing sequence", async () => {
  const { store, persistence } = createTestStore();
  const workspace = await store.create({ sessionId: SESSION, horizon: "project" });
  const approach = { id: "app_3", summary: "Survey", declaredAt: 50 };
  const record: StoredWorkingContextRecord = { formatVersion: 1, operations: [], workspace: { ...workspace, approach } };
  for (const [label, raw] of [
    ["stage", { ...record, workspace: { ...workspace, horizon: "stage", approach } }],
    ["invalid object", { ...record, workspace: { ...workspace, approach: null } }],
    ...Object.entries({
      "invalid ID": { id: "app_0" }, "invalid declaration time": { declaredAt: -1 },
      "invalid reaffirmation time": { reaffirmedAt: "later" }, "blank summary": { summary: "  " },
      "absent milestone": { targetMilestoneId: "ms_1" },
    }).map(([label, fields]) => [label, { ...record, workspace: { ...workspace, approach: { ...approach, ...fields } } }] as const),
    ["negative sequence", { ...record, lastApproachSeq: -1 }], ["sequence preceding active ID", { ...record, lastApproachSeq: 2 }],
    ["unsafe sequence", { ...record, lastApproachSeq: Number.MAX_SAFE_INTEGER + 1 }],
    ["sequence on a stage", { ...record, workspace: { ...workspace, horizon: "stage" }, lastApproachSeq: 3 }],
  ] as const) {
    const reader = createTestStore({ persistence: { ...persistence, load: async () => raw } }).store;
    await expectWorkspaceError(reader.get(SESSION, "ws_1"), "workspace_corrupt", label);
  }
  await persistence.save(SESSION, record);
  await store.update(updateOf(1, "clear", { setApproach: null }));
  const replacement = await store.update(updateOf(2, "replace", { setApproach: { summary: "Survey" } }));
  assert.equal(replacement.approach?.id, "app_4");
  await persistence.save(SESSION, { ...record, workspace, lastApproachSeq: Number.MAX_SAFE_INTEGER });
  await expectWorkspaceError(store.update(updateOf(1, "exhausted", { setApproach: { summary: "Survey" } })), "invalid_request", "exhausted ID sequence");
  assert.deepEqual(await store.get(SESSION, "ws_1"), workspace);
});

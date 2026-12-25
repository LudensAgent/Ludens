import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createFencedWorkingContextStore,
  createFileWorkingContextPersistence,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  validateWorkingContextLimits,
  type StoredWorkingContextRecord,
  type WorkingContextPersistence,
} from "@ludensagent/core/context-state/workspace-store.ts";
import { resolveSuspendedStages } from "@ludensagent/core/context-state/workspace-overview.ts";
import { isWorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContextStore,
} from "@ludensagent/core/context-state/workspace-types.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import { createClock } from "../session/helpers.ts";
import {
  SESSION,
  createTestStore,
  publishOf,
  expectWorkspaceError,
  updateOf,
} from "./workspace-test-helpers.ts";

test("creates, selects, reads, and lists a workspace", async () => {
  const { store } = createTestStore();
  const created = await store.create({
    sessionId: SESSION,
    taskRef: "task_1",
    summary: "Find a safe site",
  });
  assert.equal(created.workspaceId, "ws_1");
  assert.equal(created.revision, 1);
  assert.equal(created.lifecycle, "open");
  assert.equal(created.taskRef, "task_1");
  assert.equal(created.worldBindingKey, "world:test");
  assert.deepEqual(created.findings, []);

  const active = await store.getActive(SESSION);
  assert.equal(active?.workspaceId, "ws_1");

  const loaded = await store.get(SESSION, "ws_1");
  assert.deepEqual(loaded, created);
  assert.equal(await store.get(SESSION, "ws_missing"), null);

  const list = await store.list(SESSION);
  assert.deepEqual(list, [
    {
      workspaceId: "ws_1",
      taskRef: "task_1",
      lifecycle: "open",
      revision: 1,
      summary: "Find a safe site",
      updatedAt: created.updatedAt,
    },
  ]);

  const second = await store.create({
    sessionId: SESSION,
    summary: "Second task",
  });
  assert.equal(second.workspaceId, "ws_2");
  await store.select(SESSION, "ws_1");
  assert.equal((await store.getActive(SESSION))?.workspaceId, "ws_1");
  assert.equal((await store.list(SESSION)).length, 2);
});

test("persists, projects, updates and clears the optional stage goal kind", async () => {
  const { store, persistence } = createTestStore();
  const { workspaceId } = await store.create({ sessionId: SESSION, horizon: "stage", goalKind: "exploration" });
  const reopened = createTestStore({ persistence }).store;
  for (const [label, revision, change, expected] of [
    ["created", 1, undefined, "exploration"],
    ["retained", 1, { summary: "First reading" }, "exploration"],
    ["updated", 2, { goalKind: "gathering" }, "gathering"],
    ["cleared", 3, { goalKind: null }, undefined],
  ] as const) {
    if (change) await reopened.update(updateOf(revision, label, change));
    const loaded = await reopened.get(SESSION, workspaceId);
    const [summary] = await reopened.list(SESSION);
    assert.ok(loaded, label);
    for (const projection of [loaded, summary]) {
      assert.equal(projection.goalKind, expected, label);
      assert.equal(Object.hasOwn(projection, "goalKind"), expected !== undefined, label);
    }
  }

  const record = await persistence.load(SESSION, workspaceId) as StoredWorkingContextRecord;
  for (const invalid of ["other", 42, null]) {
    const goalKind = invalid as never;
    await expectWorkspaceError(store.create({ sessionId: SESSION, goalKind }), "invalid_request", `create ${invalid}`);
    if (invalid !== null) {
      await expectWorkspaceError(store.update(updateOf(3, "cleared", { goalKind })), "invalid_request", `retry with invalid goalKind ${invalid}`);
      await expectWorkspaceError(store.update(updateOf(4, "invalid", { goalKind })), "invalid_request", `update ${invalid}`);
    }
    await persistence.save(SESSION, { ...record, workspace: { ...record.workspace, goalKind } });
    await expectWorkspaceError(reopened.get(SESSION, workspaceId), "workspace_corrupt", `load ${invalid}`);
    await persistence.save(SESSION, record);
  }
});

test("lists stored switch metadata for suspended stages", async () => {
  for (const [label, metadata] of [
    ["kind and reason", { switchKind: "blocked", switchReason: "No crossing was observed" }],
    ["kind only", { switchKind: "reprioritize" }],
    ["reason only", { switchReason: "Waiting for a measurement" }],
    ["no switch metadata", {}],
  ] as const) {
    const { store } = createTestStore();
    await store.create({ sessionId: SESSION, horizon: "stage", goal: "Survey the route" });
    await store.setLifecycle({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 1,
      operationId: "suspend",
      lifecycle: "suspended",
      ...metadata,
    });

    for (const [seam, summaries] of [
      ["list", await store.list(SESSION)],
      ["resolveSuspendedStages", await resolveSuspendedStages(store, SESSION)],
    ] as const) {
      assert.equal(summaries.length, 1, `${label} via ${seam}`);
      const [summary] = summaries;
      const switchMetadata = Object.fromEntries(
        Object.entries(summary).filter(([key]) => key === "switchKind" || key === "switchReason")
      );
      assert.deepEqual(switchMetadata, metadata, `${label} via ${seam}`);
    }
  }
});

test("persists only the explicitly focused checklist item and leaves completion to the Agent", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-checklist-focus-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { store } = createTestStore({
    persistence: createFileWorkingContextPersistence({ dataDir }),
  });
  const created = await store.create({
    sessionId: SESSION,
    goal: "Survey the route",
    checklist: ["Measure distance", "Compare routes"],
  });
  const added = await store.update(updateOf(1, "add", {
    goal: "Survey both routes",
    revisionReason: "A second route is available",
    checklistOps: [{ op: "add", text: "Record results", note: "Use the same units" }],
  }));
  assert.deepEqual(added.checklist?.map((item) => item.status), ["pending", "pending", "pending"]);

  const first = await store.update(updateOf(2, "focus_second", {
    checklistOps: [{ op: "activate", id: "chk_2", note: "Compare distances" }],
  }));
  assert.deepEqual(first.checklist?.map((item) => item.status), ["pending", "active", "pending"]);
  const switched = await store.update(updateOf(3, "focus_third", {
    checklistOps: [{ op: "activate", id: "chk_3" }],
  }));

  const { store: reopened } = createTestStore({
    persistence: createFileWorkingContextPersistence({ dataDir }),
  });
  const loaded = await reopened.get(SESSION, created.workspaceId);
  assert.ok(loaded);
  assert.ok(switched.updatedAt > first.updatedAt);
  assert.deepEqual(loaded.checklist, [
    { id: "chk_1", text: "Measure distance", status: "pending", updatedAt: created.updatedAt },
    { id: "chk_2", text: "Compare routes", status: "pending", note: "Compare distances", updatedAt: switched.updatedAt },
    { id: "chk_3", text: "Record results", status: "active", note: "Use the same units", updatedAt: switched.updatedAt },
  ]);
  assert.equal(loaded.unfinishedRevisions, 1);
  assert.equal(loaded.lastProgressAt, created.updatedAt);
  const [summary] = await reopened.list(SESSION);
  assert.equal(summary.checklistDone, 0);
  assert.equal(summary.checklistTotal, 3);

  const completed = await store.update(updateOf(4, "complete_focus", {
    checklistOps: [{ op: "mark_done", id: "chk_3", evidence: "Measurements recorded" }],
  }));
  assert.deepEqual(completed.checklist?.map((item) => item.status), ["pending", "pending", "done"]);
});

test("protects an active-only stage against invalid focus changes and unreasoned revisions", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION, horizon: "stage", goal: "Survey", checklist: ["Measure"] });
  const other = await store.create({ sessionId: SESSION, horizon: "stage", select: false, checklist: ["Compare"] });
  await store.update(updateOf(1, "other_focus", {
    workspaceId: other.workspaceId,
    checklistOps: [{ op: "activate", id: "chk_1" }],
  }));
  const focused = await store.update(updateOf(1, "focus", {
    checklistOps: [{ op: "activate", id: "chk_1" }],
  }));
  const edit = updateOf(focused.revision, "revise");
  const misplacedDrop = { op: "drop" as const, id: "chk_1", revisionReason: "No longer needed" };
  const cases = [
    ["unknown item", () => store.update({
      ...edit,
      checklistOps: [{ op: "reopen", id: "chk_1" }, { op: "activate", id: "chk_missing" }],
    }), /chk_missing does not exist/],
    ["empty note", () => store.update({
      ...edit, checklistOps: [{ op: "activate", id: "chk_1", note: "" }],
    }), /activate note must be a non-empty string/],
    ["drop focus", () => store.update({
      ...edit, checklistOps: [{ op: "drop", id: "chk_1" }],
    }), /requires revisionReason as a top-level field on context__workspace, not inside checklistOps\[0\]/],
    ["drop focus with nested reason", () => store.update({
      ...edit, checklistOps: [misplacedDrop],
    }), /Found revisionReason inside checklistOps\[0\].*top-level field on context__workspace/],
    ["drop with both top-level and nested reasons", () => store.update({
      ...edit, revisionReason: "Survey scope changed",
      checklistOps: [{ op: "mark_blocked", id: "chk_1" }, misplacedDrop],
    }), /Found revisionReason inside checklistOps\[1\].*top-level field on context__workspace/],
    ["change goal", () => store.update({ ...edit, goal: "Review" }), /requires revisionReason/],
    ["suspend via update", () => store.update({ ...edit, lifecycle: "suspended" }),
      /requires switchReason or revisionReason/],
    ["suspend via lifecycle", () => store.setLifecycle({ ...edit, lifecycle: "suspended" }),
      /requires switchReason or revisionReason/],
    ["create another stage", () => store.create({ sessionId: SESSION, horizon: "stage" }),
      /requires switchKind, switchReason, and exitCriterion/],
    ["select another stage", () => store.select(SESSION, other.workspaceId),
      /requires switchKind and switchReason/],
  ] as const;
  for (const [label, run, message] of cases) {
    await assert.rejects(run(), { code: "invalid_request", message }, label);
  }
  assert.deepEqual(await store.getActive(SESSION), focused);

  const revised = await store.update({ ...edit, goal: "Review", revisionReason: "Survey scope changed" });
  assert.equal(revised.unfinishedRevisions, 1);
  const dropped = await store.update(updateOf(3, "drop_with_reason", {
    checklistOps: [{ op: "drop", id: "chk_1" }],
    revisionReason: "Measurement is no longer required",
  }));
  assert.equal(dropped.checklist?.[0].status, "dropped");
  assert.equal(dropped.unfinishedRevisions, 2);
  assert.equal(dropped.lastProgressAt, focused.lastProgressAt);
  assert.equal((await store.get(SESSION, other.workspaceId))?.checklist?.[0].status, "active");
});

test("updates with CAS, idempotency, and no partial writes", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION, summary: "initial" });

  const updated = await store.update(
    updateOf(1, "call_1", {
      summary: "revised",
      addFindings: [
        {
          statement: "The site is flat",
          kind: "extracted",
          evidenceRefs: ["world:site"],
        },
      ],
      addConstraints: [
        { text: "Keep the base within 10 blocks", evidenceRefs: ["rule:1"] },
      ],
      addUncertainties: ["Water source unknown"],
      addConflicts: ["Two maps disagree"],
      addPendingQueries: ["Check the north side"],
      addDecisionRefs: ["decision:1"],
      addEvidenceRefs: ["evidence:1"],
      addArtifactRefs: ["ctx-artifact:one"],
    })
  );
  assert.equal(updated.revision, 2);
  assert.equal(updated.summary, "revised");
  assert.equal(updated.findings.length, 1);
  assert.equal(updated.findings[0].statement, "The site is flat");
  assert.equal(updated.findings[0].kind, "extracted");
  assert.deepEqual(updated.findings[0].evidenceRefs, ["world:site"]);
  assert.equal(updated.constraints.length, 1);
  assert.deepEqual(updated.uncertainties, ["Water source unknown"]);
  assert.deepEqual(updated.conflicts, ["Two maps disagree"]);
  assert.deepEqual(updated.pendingQueries, ["Check the north side"]);
  assert.deepEqual(updated.decisionRefs, ["decision:1"]);
  assert.deepEqual(updated.evidenceRefs, ["evidence:1"]);
  assert.deepEqual(updated.artifactRefs, ["ctx-artifact:one"]);

  const retried = await store.update(
    updateOf(1, "call_1", { summary: "should not apply" })
  );
  assert.equal(retried.revision, 2);
  assert.equal(retried.summary, "revised");

  await expectWorkspaceError(
    store.update(updateOf(1, "call_2", { summary: "stale" })),
    "revision_conflict"
  );
  const current = await store.get(SESSION, "ws_1");
  assert.equal(current?.summary, "revised");
  assert.equal(current?.revision, 2);

  const reopened = await store.update(
    updateOf(2, "call_3", { lifecycle: "suspended" })
  );
  assert.equal(reopened.lifecycle, "suspended");
  assert.equal(await store.getActive(SESSION), null);
  await store.select(SESSION, "ws_1");
  assert.equal((await store.getActive(SESSION))?.lifecycle, "suspended");
  await expectWorkspaceError(
    store.update(
      updateOf(3, "call_4", { summary: "x".repeat(2_001) })
    ),
    "budget_exceeded"
  );
});

test("enforces counts, string limits, and total size without mutating", async () => {
  const { store } = createTestStore({
    limits: {
      maxFindings: 1,
      maxSummaryChars: 5,
      maxTotalChars: 1_200,
    },
  });
  await store.create({ sessionId: SESSION });
  await expectWorkspaceError(
    store.create({ sessionId: SESSION, summary: "too long" }),
    "budget_exceeded"
  );
  await expectWorkspaceError(
    store.update(
      updateOf(1, "call_1", {
        addFindings: [
          { statement: "one", kind: "extracted" },
          { statement: "two", kind: "inferred" },
        ],
      })
    ),
    "budget_exceeded"
  );
  const unchanged = await store.get(SESSION, "ws_1");
  assert.equal(unchanged?.revision, 1);
  assert.equal(unchanged?.findings.length, 0);

  await expectWorkspaceError(
    store.update(updateOf(1, "call_2", { summary: "123456" })),
    "budget_exceeded"
  );
});

test("removes only the requested constraint IDs and replays the removal once", async (t) => {
  for (const horizon of ["project", "stage"] as const) {
    await t.test(horizon, async () => {
      const { store } = createTestStore();
      const workspace = await store.create({
        sessionId: SESSION, horizon,
        constraints: [
          { text: "Limit transfers", appliesWhen: "Quota is low", revisitWhen: "Quota increases" },
          { text: "Keep the gate clear", appliesWhen: "Gate is open", revisitWhen: "Gate closes" },
          { text: "Use one channel", appliesWhen: "Single channel available", revisitWhen: "Second channel opens" },
        ],
      });
      const [first, kept, last] = workspace.constraints;
      for (const [label, value] of [
        ["not an array", first.id], ["empty list", []], ["non-string ID", [first.id, 3]], ["empty ID", [""]],
      ] as const) {
        await assert.rejects(store.update(updateOf(1, "remove", { removeConstraintIds: value as never })),
          { code: "invalid_request" }, label);
      }
      assert.deepEqual(await store.get(SESSION, workspace.workspaceId), workspace);
      const remove = updateOf(1, "remove", { removeConstraintIds: [last.id, "unknown", first.id, last.id] });
      const updated = await store.update(remove);
      assert.deepEqual(updated.constraints, [kept]);
      assert.equal(updated.revision, 2);
      assert.deepEqual(await store.update(remove), updated);
      assert.deepEqual(await store.get(SESSION, workspace.workspaceId), updated);
      const unmatched = await store.update(updateOf(2, "unknown", { removeConstraintIds: ["unknown"] }));
      assert.deepEqual(unmatched.constraints, [kept]);
      assert.equal(unmatched.revision, 3);
    });
  }
});

test("project and stage writes require both appliesWhen and revisitWhen for every new constraint", async (t) => {
  const invalidSets = [
    ["missing revisitWhen", [
      { text: "Limit transfers", appliesWhen: "Quota is low", revisitWhen: "Quota increases" },
      { text: "Keep the gate clear", appliesWhen: "Gate is open" },
    ]],
    ["missing appliesWhen", [
      { text: "Limit transfers", revisitWhen: "Quota increases" },
    ]],
    ["missing both", [
      { text: "Keep the gate clear" },
    ]],
  ] as const;
  for (const horizon of ["project", "stage"] as const) {
    await t.test(horizon, async () => {
      const { store } = createTestStore();
      const initial = await store.create({ sessionId: SESSION, horizon });
      for (const [caseLabel, constraints] of invalidSets) {
        for (const [operation, write] of [
          ["create", () => store.create({ sessionId: SESSION, horizon, constraints: [...constraints], select: false })],
          ["update", () => store.update(updateOf(1, `add_${caseLabel}`, { addConstraints: [...constraints] }))],
        ] as const) {
          await assert.rejects(write, {
            code: "invalid_request",
            message: `${horizon} constraints require both appliesWhen (specific hazard, site, or condition) and revisitWhen (observable change warranting reconsideration)`,
          }, `${horizon} ${operation} ${caseLabel}`);
          assert.equal((await store.list(SESSION)).length, 1, `${horizon} ${operation} ${caseLabel}`);
          assert.deepEqual(await store.getActive(SESSION), initial, `${horizon} ${operation} ${caseLabel}`);
        }
      }
      const valid = await store.update(updateOf(1, "add_valid", {
        addConstraints: [{ text: "Limit transfers", appliesWhen: "Quota is low", revisitWhen: "Quota increases" }],
      }));
      assert.deepEqual(
        valid.constraints.map(({ text, appliesWhen, revisitWhen }) => [text, appliesWhen, revisitWhen]),
        [["Limit transfers", "Quota is low", "Quota increases"]],
      );
      assert.equal(typeof valid.constraints[0]?.createdAt, "number");
    });
  }
});

test("validates constraint conditions on writes and rejects malformed persisted conditions", async () => {
  const { store, persistence } = createTestStore();
  const limit = "a".repeat(240);
  const created = await store.create({
    sessionId: SESSION, constraints: [{ text: "Limit transfer", appliesWhen: ` ${limit} `, revisitWhen: limit }],
  });
  assert.equal(created.constraints[0].appliesWhen, limit);
  assert.equal(created.constraints[0].revisitWhen, limit);
  const { workspaceId } = created;
  const record = await persistence.load(SESSION, workspaceId) as StoredWorkingContextRecord;
  const broken = createTestStore();
  await expectWorkspaceError(store.create({ sessionId: SESSION, constraints: null as never }), "invalid_request", "non-array constraints");
  for (const field of ["appliesWhen", "revisitWhen"]) {
    for (const [reason, value, code] of [
      ["non-string", false, "invalid_request"], ["null", null, "invalid_request"],
      ["empty", "", "invalid_request"], ["whitespace", " \n ", "invalid_request"],
      ["too long", "a".repeat(241), "budget_exceeded"],
    ] as const) {
      const label = `${field}: ${reason}`;
      const constraint = { text: "Defer transfer", [field]: value };
      await expectWorkspaceError(store.create({ sessionId: SESSION, constraints: [constraint] }), code, `create ${label}`);
      await expectWorkspaceError(store.update(updateOf(1, "update", { addConstraints: [constraint] })), code, `update ${label}`);
      await expectWorkspaceError(store.submitCandidate({
        sessionId: SESSION, workspaceId, operationId: "submit", expectedRevision: 1, draft: {
          workspaceId, expectedRevision: 1, summary: "", findings: [], constraints: [{ ...constraint, evidenceRefs: [{ ref: "reading:1" }] }],
          uncertainties: [], coverage: { reviewedRefs: [], omittedRefs: [], unresolved: [] },
        },
      }), code, `candidate ${label}`);
      await broken.persistence.save(SESSION, {
        ...record,
        workspace: { ...created, constraints: [{ id: "wc_1", evidenceRefs: [], ...constraint }] },
      });
      await expectWorkspaceError(broken.store.get(SESSION, workspaceId), "workspace_corrupt", `load ${label}`);
    }
  }
  assert.equal((await store.list(SESSION)).length, 1);
  assert.deepEqual(await store.get(SESSION, workspaceId), created);
  assert.equal(await store.getCandidate(SESSION, workspaceId, "submit"), null);
});

test("suspends and closes with selection cleanup and read-only closure", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION });
  const suspended = await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_s",
    lifecycle: "suspended",
  });
  assert.equal(suspended.lifecycle, "suspended");
  assert.equal(await store.getActive(SESSION), null);

  const retry = await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_s",
    lifecycle: "suspended",
  });
  assert.equal(retry.revision, 2);

  const closed = await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_c",
    lifecycle: "closed",
  });
  assert.equal(closed.lifecycle, "closed");
  assert.equal(await store.getActive(SESSION), null);
  assert.equal((await store.get(SESSION, "ws_1"))?.lifecycle, "closed");
  await expectWorkspaceError(
    store.update(updateOf(3, "call_u", { summary: "late" })),
    "workspace_closed"
  );
  await expectWorkspaceError(
    store.select(SESSION, "ws_1"),
    "workspace_closed"
  );
  await expectWorkspaceError(
    store.setLifecycle({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 3,
      operationId: "call_c2",
      lifecycle: "closed",
    }),
    "workspace_closed"
  );
});

test("isolates workspaces and enforces the workspace count", async () => {
  const { store } = createTestStore({ limits: { maxWorkspacesPerSession: 2 } });
  const first = await store.create({
    sessionId: SESSION,
    summary: "first",
  });
  const second = await store.create({
    sessionId: SESSION,
    summary: "second",
  });
  assert.notEqual(first.workspaceId, second.workspaceId);
  await store.update(
    updateOf(1, "call_1", {
      workspaceId: first.workspaceId,
      addConstraints: [{ text: "Only first" }],
    })
  );
  const firstCurrent = await store.get(SESSION, first.workspaceId);
  const secondCurrent = await store.get(SESSION, second.workspaceId);
  assert.equal(firstCurrent?.constraints.length, 1);
  assert.equal(secondCurrent?.constraints.length, 0);
  await expectWorkspaceError(
    store.create({ sessionId: SESSION, summary: "third" }),
    "budget_exceeded"
  );
  await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: second.workspaceId,
    expectedRevision: second.revision,
    operationId: "call_close_second",
    lifecycle: "closed",
  });
  const third = await store.create({ sessionId: SESSION, summary: "third after close" });
  assert.notEqual(third.workspaceId, first.workspaceId);
  assert.notEqual(third.workspaceId, second.workspaceId);
  assert.equal(
    await store.get("ses_other", first.workspaceId),
    null
  );
  await expectWorkspaceError(
    store.select("ses_other", first.workspaceId),
    "workspace_not_found"
  );
});

test("fails closed on corrupt or unknown stored records", async () => {
  const persistence = createInMemoryWorkingContextPersistence();
  const { store } = createTestStore({ persistence });
  await store.create({ sessionId: SESSION });
  const record = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  assert.ok(record !== undefined);
  await persistence.save(SESSION, {
    ...record,
    formatVersion: 2 as never,
  });
  await expectWorkspaceError(
    store.get(SESSION, "ws_1"),
    "workspace_corrupt"
  );
  await expectWorkspaceError(
    store.list(SESSION),
    "workspace_corrupt"
  );

  const broken = createInMemoryWorkingContextPersistence();
  const brokenStore = createTestStore({ persistence: broken }).store;
  await brokenStore.create({ sessionId: SESSION });
  const original = (await broken.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  await broken.save(SESSION, {
    ...original,
    workspace: { ...original.workspace, revision: 0 },
  });
  await expectWorkspaceError(
    brokenStore.get(SESSION, "ws_1"),
    "workspace_corrupt"
  );

  // Invalid persisted currentMethodRevision fails closed; legacy record without it loads cleanly.
  await broken.save(SESSION, {
    ...original,
    workspace: {
      ...original.workspace,
      currentMethod: "Legacy method",
      currentMethodRevision: 0,
    },
  });
  await expectWorkspaceError(
    brokenStore.get(SESSION, "ws_1"),
    "workspace_corrupt"
  );

  await broken.save(SESSION, {
    ...original,
    workspace: {
      ...original.workspace,
      currentMethod: "Legacy method",
    },
  });
  const legacyLoaded = await brokenStore.get(SESSION, "ws_1");
  assert.equal(legacyLoaded?.currentMethod, "Legacy method");
  assert.equal(legacyLoaded?.currentMethodRevision, undefined);
});

test("persists records and selection through a file backend", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-workspace-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const firstPersistence = createFileWorkingContextPersistence({ dataDir });
  const first = createTestStore({ persistence: firstPersistence });
  const created = await first.store.create({
    sessionId: SESSION,
    taskRef: "task_file",
    summary: "persisted",
    constraints: [
      { text: "Defer transfer", appliesWhen: "  quota is exhausted  ", evidenceRefs: ["reading:1"] },
    ],
  });
  await first.store.update(
    updateOf(1, "call_1", {
      addConstraints: [
        { text: "Defer transfer", revisitWhen: "  quota increases  " },
        { text: "Persisted constraint" },
      ],
    })
  );
  await first.store.create({
    sessionId: SESSION,
    summary: "second",
  });
  await first.store.select(SESSION, created.workspaceId);
  assert.equal(
    await firstPersistence.loadActive(SESSION),
    created.workspaceId
  );

  const secondPersistence = createFileWorkingContextPersistence({ dataDir });
  const second = createTestStore({ persistence: secondPersistence });
  const active = await second.store.getActive(SESSION);
  assert.equal(active?.workspaceId, "ws_1");
  assert.equal(active?.revision, 2);
  assert.deepEqual(active?.constraints, [
    { id: "wc_1", text: "Defer transfer", appliesWhen: "quota is exhausted", evidenceRefs: ["reading:1"], evidence: [{ ref: "reading:1" }], createdAt: 1001 },
    { id: "wc_2", text: "Defer transfer", revisitWhen: "quota increases", evidenceRefs: [], evidence: [], createdAt: 1002 },
    { id: "wc_3", text: "Persisted constraint", evidenceRefs: [], evidence: [], createdAt: 1002 },
  ]);
  assert.equal((await second.store.list(SESSION)).length, 2);

  const submittedFileCandidate = await first.store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_file_commit",
    draft: draftOf({ expectedRevision: 2 }) as never,
  });
  assert.equal(submittedFileCandidate.status, "accepted_pending_commit");
  assert.notEqual(
    await second.store.getCandidate(
      SESSION,
      "ws_1",
      "call_file_commit"
    ),
    null
  );
  const filePublished = await publishOf(second.store, 
    SESSION,
    "ws_1",
    "call_file_commit"
  );
  assert.equal(filePublished.revision, 3);

  const closed = await second.store.setLifecycle({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 3,
    operationId: "call_close",
    lifecycle: "closed",
  });
  assert.equal(closed.lifecycle, "closed");
  const third = createTestStore({
    persistence: createFileWorkingContextPersistence({ dataDir }),
  });
  assert.equal(await third.store.getActive(SESSION), null);
  assert.equal((await third.store.get(SESSION, "ws_1"))?.lifecycle, "closed");
});

test("fails closed on invalid JSON and unsafe workspace ids", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-workspace-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const persistence = createFileWorkingContextPersistence({ dataDir });
  const { store } = createTestStore({ persistence });
  await store.create({ sessionId: SESSION });
  await writeFile(join(dataDir, SESSION, "ws_1.json"), "{bad", "utf8");
  await expectWorkspaceError(
    store.get(SESSION, "ws_1"),
    "workspace_corrupt"
  );
  await expectWorkspaceError(
    store.get(SESSION, "../escape"),
    "invalid_request"
  );
});

test("binds fenced writes to one session and the ownership fence", async () => {
  const { store } = createTestStore();
  const fencedCalls: string[] = [];
  const fenced = createFencedWorkingContextStore(
    store,
    SESSION,
    async (task) => {
      fencedCalls.push("fence");
      return task();
    }
  );
  const created = await fenced.create({
    sessionId: SESSION,
    summary: "fenced",
  });
  assert.equal(created.workspaceId, "ws_1");
  assert.deepEqual(fencedCalls, ["fence"]);
  assert.equal((await fenced.getActive(SESSION))?.workspaceId, "ws_1");
  assert.deepEqual(fencedCalls, ["fence"]);
  assert.equal((await fenced.get(SESSION, "ws_1"))?.workspaceId, "ws_1");
  assert.equal((await fenced.list(SESSION)).length, 1);

  const updated = await fenced.update(
    updateOf(1, "call_update", { summary: "fenced update" })
  );
  assert.equal(updated.revision, 2);
  const suspended = await fenced.setLifecycle({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_suspend",
    lifecycle: "suspended",
  });
  assert.equal(suspended.lifecycle, "suspended");
  const selected = await fenced.select(SESSION, "ws_1");
  assert.equal(selected.workspaceId, "ws_1");
  assert.equal(fencedCalls.length, 4);
  const submitted = await fenced.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 3,
    operationId: "call_candidate",
    draft: draftOf({ expectedRevision: 3 }) as never,
  });
  assert.equal(submitted.status, "accepted_pending_commit");
  assert.notEqual(
    await fenced.getCandidate(SESSION, "ws_1", "call_candidate"),
    null
  );
  const published = await publishOf(fenced, 
    SESSION,
    "ws_1",
    "call_candidate"
  );
  assert.equal(published.revision, 4);

  await expectWorkspaceError(
    fenced.create({ sessionId: "ses_2" }),
    "invalid_request"
  );
  await expectWorkspaceError(
    fenced.select("ses_2", "ws_1"),
    "invalid_request"
  );
  await expectWorkspaceError(
    fenced.submitCandidate({
      sessionId: "ses_2",
      workspaceId: "ws_1",
      expectedRevision: 1,
      operationId: "call_cross",
      draft: draftOf() as never,
    }),
    "invalid_request"
  );
  await expectWorkspaceError(
    publishOf(fenced, "ses_2", "ws_1", "call_cross"),
    "invalid_request"
  );
  await expectWorkspaceError(
    fenced.getCandidate("ses_2", "ws_1", "call_cross"),
    "invalid_request"
  );

  const rejecting = createFencedWorkingContextStore(
    store,
    SESSION,
    async () => {
      throw new Error("lease lost");
    }
  );
  await assert.rejects(
    rejecting.update(updateOf(1, "call_x", { summary: "no" })),
    /lease lost/
  );
});

test("allows lifecycle changes when current content limits are lower", async () => {
  const persistence = createInMemoryWorkingContextPersistence();
  const wide = createTestStore({
    persistence,
    limits: { maxSummaryChars: 2_000 },
  });
  const workspace = await wide.store.create({
    sessionId: SESSION,
    summary: "x".repeat(300),
  });
  const narrow = createTestStore({
    persistence,
    limits: { maxSummaryChars: 5 },
  });
  const suspended = await narrow.store.setLifecycle({
    sessionId: SESSION,
    workspaceId: workspace.workspaceId,
    expectedRevision: 1,
    operationId: "call_suspend",
    lifecycle: "suspended",
  });
  assert.equal(suspended.lifecycle, "suspended");
  const closed = await narrow.store.setLifecycle({
    sessionId: SESSION,
    workspaceId: workspace.workspaceId,
    expectedRevision: 2,
    operationId: "call_close",
    lifecycle: "closed",
  });
  assert.equal(closed.lifecycle, "closed");
});

test("update can close over-budget content only when leaving it untouched", async () => {
  const { store, persistence } = createTestStore();
  await store.create({ sessionId: SESSION, summary: "Original summary" });
  const { store: narrow } = createTestStore({ persistence, limits: { maxSummaryChars: 4 } });
  const close = { ...updateOf(1, "finish"), lifecycle: "closed" } as const;
  await expectWorkspaceError(narrow.update({ ...close, summary: "Still too long" }), "budget_exceeded");
  assert.equal((await narrow.getActive(SESSION))?.summary, "Original summary");
  const closed = await narrow.update({ ...close, switchKind: "blocked", switchReason: "No access" });
  assert.equal(closed.lifecycle, "closed");
  assert.equal(closed.summary, "Original summary");
  assert.equal(closed.revision, 2);
});

test("validates construction and limits", async () => {
  assert.throws(
    () =>
      createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(),
        limits: { maxFindings: 0 },
      }),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      assert.equal((error as { code: string }).code, "invalid_request");
      return true;
    }
  );
  assert.throws(
    () => validateWorkingContextLimits({ ...DEFAULT_WORKING_CONTEXT_LIMITS, maxListItems: -1 }),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      return true;
    }
  );
  assert.throws(
    () => createWorkingContextStore({ persistence: {} as never }),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      return true;
    }
  );
  assert.throws(
    () => createFileWorkingContextPersistence({ dataDir: "" }),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      return true;
    }
  );
  assert.throws(
    () =>
      createFencedWorkingContextStore(
        {} as unknown as WorkingContextStore,
        SESSION,
        async (task) => task()
      ),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      return true;
    }
  );
});

function draftOf(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    workspaceId: "ws_1",
    expectedRevision: 1,
    summary: "Distilled summary",
    findings: [
      {
        id: "f1",
        statement: "The site is flat",
        kind: "extracted",
        evidenceRefs: [{ ref: "world:site" }],
      },
    ],
    constraints: [{ text: "Stay inside", evidenceRefs: [{ ref: "rule:1" }] }],
    uncertainties: ["Water unknown"],
    coverage: {
      reviewedRefs: [
        { ref: "world:site", ranges: [{ offset: 0, endOffset: 4 }] },
      ],
      omittedRefs: ["world:other"],
      unresolved: ["Check the north side"],
    },
    releaseCandidates: ["ctx-artifact:one"],
    ...overrides,
  };
}

test("stages and publishes a distillation candidate", async () => {
  const { store, persistence } = createTestStore();
  await store.create({ sessionId: SESSION });
  const submitted = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_commit",
    draft: draftOf() as never,
  });
  assert.equal(submitted.status, "accepted_pending_commit");
  if (submitted.status !== "accepted_pending_commit") {
    return;
  }
  assert.equal(submitted.candidateId, "dc_1");
  const pending = await store.getCandidate(
    SESSION,
    "ws_1",
    "call_commit"
  );
  assert.equal(pending?.candidateId, "dc_1");
  const before = await store.get(SESSION, "ws_1");
  assert.equal(before?.revision, 1);
  assert.equal(before?.findings.length, 0);

  const published = await publishOf(store, 
    SESSION,
    "ws_1",
    "call_commit"
  );
  assert.equal(published.revision, 2);
  assert.equal(published.summary, "Distilled summary");
  assert.equal(published.findings.length, 1);
  assert.equal(published.findings[0].id, "f1");
  assert.equal(published.findings[0].kind, "extracted");
  assert.deepEqual(published.findings[0].evidenceRefs, ["world:site"]);
  assert.equal(published.constraints.length, 1);
  assert.deepEqual(published.uncertainties, ["Water unknown"]);
  assert.deepEqual(published.pendingQueries, ["Check the north side"]);
  assert.deepEqual(published.coverage, {
    reviewedRefs: [
      {
        ref: "world:site",
        ranges: [{ offset: 0, endOffset: 4 }],
      },
    ],
    omittedRefs: ["world:other"],
    unresolved: ["Check the north side"],
    partialRefs: [],
    unverifiedRefs: [],
  });
  assert.deepEqual(published.releaseCandidates, ["ctx-artifact:one"]);
  assert.equal(
    published.evidenceRefs.includes("world:site"),
    true
  );
  assert.equal(
    published.artifactRefs.includes("ctx-artifact:one"),
    true
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_commit"),
    null
  );

  const retried = await publishOf(store, 
    SESSION,
    "ws_1",
    "call_commit"
  );
  assert.equal(retried.revision, 2);
  const resubmitted = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_commit",
    draft: draftOf() as never,
  });
  assert.deepEqual(resubmitted, {
    status: "already_published",
    workspaceId: "ws_1",
    revision: 2,
  });
  const record = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  assert.deepEqual(record.candidates, []);
});

test("candidate CAS, idempotency, bounds, and closed workspaces", async () => {
  const { store } = createTestStore({
    limits: { maxCandidates: 1 },
  });
  await store.create({ sessionId: SESSION });
  const first = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_one",
    draft: draftOf() as never,
  });
  assert.equal(first.status, "accepted_pending_commit");
  const repeated = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_one",
    draft: draftOf() as never,
  });
  assert.equal(
    repeated.status === "accepted_pending_commit" ? repeated.candidateId : "",
    first.status === "accepted_pending_commit" ? first.candidateId : ""
  );
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 1,
      operationId: "call_two",
      draft: draftOf() as never,
    }),
    "budget_exceeded"
  );
  await store.update(updateOf(1, "call_update", { summary: "newer" }));
  const conflicted = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_stale",
    draft: draftOf() as never,
  }).catch((error: unknown) => error);
  assert.equal(isWorkingContextError(conflicted), true);
  assert.equal(
    (conflicted as { code: string }).code,
    "revision_conflict"
  );
  await expectWorkspaceError(
    publishOf(store, SESSION, "ws_1", "call_one"),
    "revision_conflict"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_one"),
    null
  );
  const fresh = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_fresh",
    draft: draftOf({ expectedRevision: 2 }) as never,
  });
  assert.equal(fresh.status, "accepted_pending_commit");
  await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_close",
    lifecycle: "closed",
  });
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 3,
      operationId: "call_closed",
      draft: draftOf({ expectedRevision: 3 }) as never,
    }),
    "workspace_closed"
  );
  await expectWorkspaceError(
    publishOf(store, SESSION, "ws_1", "call_missing"),
    "candidate_not_found"
  );
});

test("fails closed on a malformed stored candidate", async () => {
  const persistence = createInMemoryWorkingContextPersistence();
  const { store } = createTestStore({ persistence });
  await store.create({ sessionId: SESSION });
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_commit",
    draft: draftOf() as never,
  });
  const record = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  await persistence.save(
    SESSION,
    {
      ...record,
      candidates: [{ ...record.candidates![0], draft: { bad: true } }],
    } as unknown as StoredWorkingContextRecord
  );
  await expectWorkspaceError(
    store.get(SESSION, "ws_1"),
    "workspace_corrupt"
  );
});

test("rejects malformed distillation drafts before staging", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION });
  const base = draftOf();
  const variants: Array<Record<string, unknown>> = [
    { summary: "x".repeat(2_001) },
    { findings: "x" },
    {
      findings: [
        { id: "f", statement: "x", kind: "extracted", evidenceRefs: [] },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "guess",
          evidenceRefs: [{ ref: "r" }],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r" }],
        },
        {
          id: "f",
          statement: "y",
          kind: "extracted",
          evidenceRefs: [{ ref: "r" }],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: "x",
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r", contentHash: 1 }],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r", ranges: {} }],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [
            { ref: "r", ranges: [{ offset: -1, endOffset: 1 }] },
          ],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r" }],
          assumptions: "x",
        },
      ],
    },
    { constraints: "x" },
    { constraints: [{ text: "", evidenceRefs: [{ ref: "r" }] }] },
    { constraints: [{ text: "x", evidenceRefs: [] }] },
    { uncertainties: "x" },
    { uncertainties: [""] },
    { coverage: {} },
    { coverage: { reviewedRefs: "x", omittedRefs: [], unresolved: [] } },
    { coverage: { reviewedRefs: [], omittedRefs: "x", unresolved: [] } },
    { coverage: { reviewedRefs: [], omittedRefs: [], unresolved: "x" } },
    { coverage: { reviewedRefs: [], omittedRefs: [], unresolved: [""] } },
    {
      coverage: {
        reviewedRefs: [{ ref: "r", ranges: "x" }],
        omittedRefs: [],
        unresolved: [],
      },
    },
    { releaseCandidates: "x" },
    { releaseCandidates: ["not-an-artifact"] },
    { workspaceId: "ws_other" },
    { coverage: 1 },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [1],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r", freshness: "bad" }],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r" }],
          assumptions: [""],
        },
      ],
    },
    {
      coverage: {
        reviewedRefs: [],
        omittedRefs: [],
        unresolved: [],
        partialRefs: "x",
      },
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r" }],
          assumptions: ["a".repeat(1_001)],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "r" }],
          applicability: [""],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: Array.from({ length: 129 }, () => ({
            ref: "r",
          })),
        },
      ],
    },
  ];
  for (const [index, variant] of variants.entries()) {
    await assert.rejects(
      store.submitCandidate({
        sessionId: SESSION,
        workspaceId: "ws_1",
        expectedRevision: 1,
        operationId: `call_bad_${index}`,
        draft: { ...base, ...variant } as never,
      }),
      (error: unknown) => {
        assert.equal(
          isWorkingContextError(error),
          true,
          `variant ${index}`
        );
        const code = (error as { code: string }).code;
        assert.equal(
          code === "invalid_request" || code === "budget_exceeded",
          true,
          `variant ${index} code ${code}`
        );
        return true;
      }
    );
  }
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 1,
      operationId: "call_total",
      draft: {
        ...base,
        findings: Array.from({ length: 64 }, (_, index) => ({
          id: `f${index}`,
          statement: "x".repeat(1_000),
          kind: "extracted",
          evidenceRefs: [{ ref: "r" }],
        })),
      } as never,
    }),
    "budget_exceeded"
  );
  await expectWorkspaceError(
    store.submitCandidate(null as never),
    "invalid_request"
  );
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 0,
      operationId: "call_rev_zero",
      draft: draftOf() as never,
    }),
    "invalid_request"
  );
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_missing",
      expectedRevision: 1,
      operationId: "call_missing",
      draft: draftOf({ workspaceId: "ws_missing" }) as never,
    }),
    "workspace_not_found"
  );
});

test("fails closed on malformed stored candidates", async () => {
  const persistence = createInMemoryWorkingContextPersistence();
  const { store } = createTestStore({ persistence });
  await store.create({ sessionId: SESSION });
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_base",
    draft: draftOf() as never,
  });
  const base = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  const candidate = base.candidates![0];
  await persistence.save(SESSION, {
    ...structuredClone(base),
    candidates: undefined,
  } as unknown as StoredWorkingContextRecord);
  assert.notEqual(await store.get(SESSION, "ws_1"), null);
  await persistence.save(SESSION, structuredClone(base));
  const variants: Array<(record: StoredWorkingContextRecord) => unknown> = [
    (record) => ({ ...record, candidates: [{}] }),
    (record) => ({ ...record, candidates: {} }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, expectedRevision: 2 },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, draft: { ...candidate.draft, findings: [{}] } },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                ...candidate.draft.findings[0],
                applicability: "x",
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, candidateId: "" },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, sessionId: "ses_other" },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, expectedRevision: 0 },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, createdAt: -1 },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, draft: { ...candidate.draft, summary: 1 } },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        { ...candidate, draft: { ...candidate.draft, findings: "x" } },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                id: "f",
                statement: "x",
                kind: "extracted",
                evidenceRefs: "x",
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                id: "f",
                statement: "x",
                kind: "extracted",
                evidenceRefs: [{ ref: "r", contentHash: "bad" }],
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                id: "f",
                statement: "x",
                kind: "extracted",
                evidenceRefs: [{ ref: "r", ranges: "x" }],
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                id: "f",
                statement: "x",
                kind: "extracted",
                evidenceRefs: [{ ref: "r" }],
                assumptions: "x",
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: { ...candidate.draft, constraints: [{}] },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: { ...candidate.draft, uncertainties: "x" },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: { ...candidate.draft, coverage: {} },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            coverage: {
              reviewedRefs: "x",
              omittedRefs: [],
              unresolved: [],
            },
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: { ...candidate.draft, releaseCandidates: "x" },
        },
      ],
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, coverage: 1 },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        coverage: { reviewedRefs: "x", omittedRefs: [], unresolved: [] },
      },
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                ...candidate.draft.findings[0],
                evidenceRefs: [1],
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                ...candidate.draft.findings[0],
                evidenceRefs: [
                  { ref: "r", freshness: "bad" },
                ],
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: {
            ...candidate.draft,
            findings: [
              {
                ...candidate.draft.findings[0],
                evidenceRefs: [
                  {
                    ref: "r",
                    ranges: [{ offset: 2, endOffset: 1 }],
                  },
                ],
              },
            ],
          },
        },
      ],
    }),
    (record) => ({
      ...record,
      candidates: [
        {
          ...candidate,
          draft: { ...candidate.draft, coverage: null },
        },
      ],
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, releaseCandidates: "x" },
    }),
  ];
  for (const [index, mutate] of variants.entries()) {
    await persistence.save(
      SESSION,
      mutate(structuredClone(base)) as StoredWorkingContextRecord
    );
    await expectWorkspaceError(
      store.get(SESSION, "ws_1"),
      "workspace_corrupt",
      `candidate variant ${index}`
    );
  }
});

test("rejects duplicate findings and over-budget candidates before staging", async () => {
  const { store } = createTestStore({
    limits: { maxEvidenceRefs: 1 },
  });
  await store.create({ sessionId: SESSION });
  const firstDraft = draftOf({
    constraints: [
      { text: "Stay inside", evidenceRefs: [{ ref: "world:site" }] },
    ],
    coverage: {
      reviewedRefs: [{ ref: "world:site" }],
      omittedRefs: [],
      unresolved: [],
    },
    releaseCandidates: [],
  });
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_one",
    draft: firstDraft as never,
  });
  await publishOf(store, SESSION, "ws_1", "call_one");

  const duplicate = draftOf({
    expectedRevision: 2,
    findings: [
      {
        id: "f1",
        statement: "Duplicate",
        kind: "inferred",
        evidenceRefs: [{ ref: "world:site" }],
      },
    ],
    coverage: {
      reviewedRefs: [{ ref: "world:site" }],
      omittedRefs: [],
      unresolved: [],
    },
    releaseCandidates: [],
  });
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 2,
      operationId: "call_two",
      draft: duplicate as never,
    }),
    "invalid_request"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_two"),
    null
  );

  const overBudget = draftOf({
    expectedRevision: 2,
    findings: [
      {
        id: "f2",
        statement: "Another",
        kind: "inferred",
        evidenceRefs: [{ ref: "world:other" }],
      },
    ],
    coverage: {
      reviewedRefs: [{ ref: "world:other" }],
      omittedRefs: [],
      unresolved: [],
    },
    releaseCandidates: [],
  });
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 2,
      operationId: "call_three",
      draft: overBudget as never,
    }),
    "budget_exceeded"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_three"),
    null
  );
});


test("deterministic candidate rejection does not consume capacity", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION });
  const first = draftOf();
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_first",
    draft: first as never,
  });
  await publishOf(store, SESSION, "ws_1", "call_first");
  for (let index = 0; index < 8; index += 1) {
    await expectWorkspaceError(
      store.submitCandidate({
        sessionId: SESSION,
        workspaceId: "ws_1",
        expectedRevision: 2,
        operationId: `call_duplicate_${index}`,
        draft: draftOf({
          expectedRevision: 2,
          findings: [
            {
              id: "f1",
              statement: "Duplicate",
              kind: "inferred",
              evidenceRefs: [{ ref: "world:site" }],
            },
          ],
        }) as never,
      }),
      "invalid_request"
    );
  }
  const valid = draftOf({
    expectedRevision: 2,
    findings: [
      {
        id: "f2",
        statement: "Valid",
        kind: "extracted",
        evidenceRefs: [{ ref: "world:site" }],
      },
    ],
  });
  const accepted = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_valid",
    draft: valid as never,
  });
  assert.equal(accepted.status, "accepted_pending_commit");
});

test("rejects a candidate whose final revision would exceed the total bound", async () => {
  const base = createTestStore();
  await base.store.create({ sessionId: SESSION });
  for (let revision = 1; revision <= 8; revision += 1) {
    await base.store.update(
      updateOf(revision, `call_update_${revision}`, { summary: "steady" })
    );
  }
  const record = (await base.persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  assert.equal(record.workspace.revision, 9);
  // Match the fields publish would add so the revision-9 merge itself does
  // not grow the object; only the 9 -> 10 digit and updatedAt may.
  record.workspace.coverage = {
    reviewedRefs: [],
    omittedRefs: [],
    unresolved: [],
    partialRefs: [],
    unverifiedRefs: [],
  };
  record.workspace.releaseCandidates = [];
  const maxTotalChars = JSON.stringify(record.workspace).length;
  const persistence = createInMemoryWorkingContextPersistence();
  await persistence.save(SESSION, record);
  await persistence.saveActive(SESSION, "ws_1");
  const { store } = createTestStore({
    persistence,
    limits: { maxTotalChars, maxCandidates: 1 },
  });
  const draft = {
    workspaceId: "ws_1",
    expectedRevision: 9,
    summary: "steady",
    findings: [],
    constraints: [],
    uncertainties: [],
    coverage: { reviewedRefs: [], omittedRefs: [], unresolved: [] },
  };
  await expectWorkspaceError(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 9,
      operationId: "call_boundary",
      draft: draft as never,
    }),
    "budget_exceeded",
    "revision 9 -> 10"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_boundary"),
    null
  );
  const accepted = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 9,
    operationId: "call_smaller",
    draft: { ...draft, summary: "s" } as never,
  });
  assert.equal(accepted.status, "accepted_pending_commit");

  // Simulate a candidate that was valid at submission but, at publish time,
  // produces a final revision-10 object that exceeds the bound. Publish must
  // settle it, not leave it pending.
  const stored = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  assert.equal(stored.candidates?.length, 1);
  if (stored.candidates === undefined) {
    assert.fail("expected a stored candidate");
  }
  stored.candidates[0].draft.summary = "steady";
  await persistence.save(SESSION, stored);
  await expectWorkspaceError(
    publishOf(store, SESSION, "ws_1", "call_smaller"),
    "budget_exceeded",
    "publish final revision"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_smaller"),
    null
  );
});

test("a transient storage failure leaves no candidate and can be retried", async () => {
  const base = createInMemoryWorkingContextPersistence();
  let failNext = false;
  const persistence: WorkingContextPersistence = {
    ...base,
    async save(sessionId, record) {
      if (failNext) {
        failNext = false;
        throw new Error("storage unavailable");
      }
      return base.save(sessionId, record);
    },
  };
  const { store } = createTestStore({ persistence });
  await store.create({ sessionId: SESSION });
  failNext = true;
  await assert.rejects(
    store.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 1,
      operationId: "call_retry",
      draft: draftOf() as never,
    }),
    /storage unavailable/
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_retry"),
    null
  );
  const retried = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_retry",
    draft: draftOf() as never,
  });
  assert.equal(retried.status, "accepted_pending_commit");
});

test("settles a candidate that becomes deterministic-invalid before publish", async () => {
  const { store, persistence } = createTestStore();
  await store.create({ sessionId: SESSION });
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_first",
    draft: draftOf() as never,
  });
  await publishOf(store, SESSION, "ws_1", "call_first");
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_second",
    draft: draftOf({
      expectedRevision: 2,
      findings: [
        {
          id: "f2",
          statement: "Later",
          kind: "extracted",
          evidenceRefs: [{ ref: "world:site" }],
        },
      ],
    }) as never,
  });
  const record = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  const candidate = record.candidates?.[0];
  assert.ok(candidate !== undefined);
  candidate.draft.findings[0].id = "f1";
  await persistence.save(SESSION, record);
  await expectWorkspaceError(
    publishOf(store, SESSION, "ws_1", "call_second"),
    "invalid_request"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_second"),
    null
  );
});

test("reports published operations only after a successful publish", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION });
  assert.equal(
    await store.hasPublishedOperation(SESSION, "ws_missing", "call_1"),
    false
  );
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_publish",
    draft: draftOf() as never,
  });
  assert.equal(
    await store.hasPublishedOperation(SESSION, "ws_1", "call_publish"),
    false
  );
  await publishOf(store, SESSION, "ws_1", "call_publish");
  assert.equal(
    await store.hasPublishedOperation(SESSION, "ws_1", "call_publish"),
    true
  );
  assert.equal(
    await store.hasPublishedOperation(SESSION, "ws_1", "call_other"),
    false
  );
});

test("rejects an invalid generated candidate id and missing publish targets", async () => {
  const persistence = createInMemoryWorkingContextPersistence();
  const invalidStore = createWorkingContextStore({
    persistence,
    clock: createClock(),
    generateId: (prefix) => (prefix === "dc" ? "" : "ws_1"),
  });
  await invalidStore.create({ sessionId: SESSION });
  await expectWorkspaceError(
    invalidStore.submitCandidate({
      sessionId: SESSION,
      workspaceId: "ws_1",
      expectedRevision: 1,
      operationId: "call_bad_id",
      draft: draftOf() as never,
    }),
    "invalid_request"
  );
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION });
  await expectWorkspaceError(
    publishOf(store, SESSION, "ws_missing", "call_missing"),
    "workspace_not_found"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_missing", "call_missing"),
    null
  );
});

for (const method of ["update", "setLifecycle"] as const) {
  test(`${method} clears candidates only after committing a close`, async () => {
    const { store } = createTestStore();
    await store.create({ sessionId: SESSION });
    await store.submitCandidate({
      ...updateOf(1, "call_pending"),
      draft: draftOf() as never,
    });
    const close = {
      ...updateOf(1, "call_close"),
      lifecycle: "closed" as const,
      ...(method === "update" ? { summary: "Final report" } : {}),
    };
    await expectWorkspaceError(store[method]({ ...close, expectedRevision: 2 }), "revision_conflict");
    assert.ok(await store.getCandidate(SESSION, "ws_1", "call_pending"));
    await store[method](close);
    assert.equal(await store.getCandidate(SESSION, "ws_1", "call_pending"), null);
    await expectWorkspaceError(publishOf(store, SESSION, "ws_1", "call_pending"), "candidate_not_found");
  });
}

test("preserves structured finding and constraint evidence through publish", async () => {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION });
  const ref = "ctx-artifact:evidence";
  const hash = `sha256:${"a".repeat(64)}`;
  const constraint = {
    text: "Both ranges",
    appliesWhen: "  input is partial  ",
    revisitWhen: "input is complete",
    evidenceRefs: [{ ref, contentHash: hash, ranges: [{ offset: 0, endOffset: 20 }] }],
  };
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_evidence",
    draft: {
      workspaceId: "ws_1",
      expectedRevision: 1,
      summary: "Evidence",
      findings: [
        {
          id: "f1",
          statement: "First range",
          kind: "extracted",
          evidenceRefs: [
            {
              ref,
              contentHash: hash,
              ranges: [{ offset: 0, endOffset: 10 }],
              freshness: "current",
            },
          ],
        },
        {
          id: "f2",
          statement: "Second range",
          kind: "extracted",
          evidenceRefs: [
            {
              ref,
              contentHash: hash,
              ranges: [{ offset: 10, endOffset: 20 }],
            },
          ],
        },
      ],
      constraints: [constraint],
      uncertainties: [],
      coverage: {
        reviewedRefs: [
          {
            ref,
            contentHash: hash,
            ranges: [{ offset: 0, endOffset: 20 }],
          },
        ],
        omittedRefs: [],
        unresolved: [],
      },
    },
  });
  const staged = await store.getCandidate(SESSION, "ws_1", "call_evidence");
  assert.deepEqual(staged?.draft.constraints, [{
    text: "Both ranges", appliesWhen: "input is partial", revisitWhen: "input is complete",
    evidenceRefs: [{ ref, contentHash: hash, ranges: [{ offset: 0, endOffset: 20 }] }],
  }]);
  const published = await publishOf(store, 
    SESSION,
    "ws_1",
    "call_evidence"
  );
  assert.deepEqual(published.findings[0].evidence, [
    {
      ref,
      contentHash: hash,
      ranges: [{ offset: 0, endOffset: 10 }],
      freshness: "current",
    },
  ]);
  assert.deepEqual(published.findings[1].evidence, [
    {
      ref,
      contentHash: hash,
      ranges: [{ offset: 10, endOffset: 20 }],
    },
  ]);
  assert.deepEqual(published.constraints[0].evidence, [
    {
      ref,
      contentHash: hash,
      ranges: [{ offset: 0, endOffset: 20 }],
    },
  ]);
  assert.equal(published.constraints[0].appliesWhen, "input is partial");
  assert.equal(published.constraints[0].revisitWhen, "input is complete");
  const reloaded = await store.get(SESSION, "ws_1");
  assert.deepEqual(
    reloaded?.findings[0].evidence,
    published.findings[0].evidence
  );
  assert.deepEqual(
    reloaded?.constraints,
    published.constraints
  );
});

test("trims the operation log when publishing a candidate", async () => {
  const { store } = createTestStore({
    limits: { maxOperations: 1 },
  });
  await store.create({ sessionId: SESSION });
  await store.update(updateOf(1, "call_update", { summary: "x" }));
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 2,
    operationId: "call_publish",
    draft: draftOf({ expectedRevision: 2 }) as never,
  });
  const published = await publishOf(store, 
    SESSION,
    "ws_1",
    "call_publish"
  );
  assert.equal(published.revision, 3);
});

test("carryOverSession copies open and suspended workspaces, clears session-local state, prunes closed refs, and stays atomic/idempotent", async () => {
  const { store } = createTestStore();
  const NEXT_SESSION = "ses_next" as SessionId;
  const EMPTY_SESSION = "ses_empty" as SessionId;

  // Empty source session is a no-op; invalid session ids fail closed.
  assert.equal(await store.carryOverSession?.(EMPTY_SESSION, NEXT_SESSION), 0);
  await expectWorkspaceError(
    store.carryOverSession!(("" as unknown) as SessionId, NEXT_SESSION),
    "invalid_request"
  );

  const project = await store.create({
    sessionId: SESSION,
    horizon: "project",
    goal: "Build long-term outpost",
    milestones: [{ title: "Iron tools" }, { title: "Nether portal" }],
    select: true,
  });
  const closedParent = await store.create({
    sessionId: SESSION,
    horizon: "project",
    goal: "Retired campaign",
    select: false,
  });
  const closedStage = await store.create({
    sessionId: SESSION,
    horizon: "stage",
    goal: "Finished gathering",
    parentWorkspaceId: project.workspaceId,
    checklist: ["Collect ore"],
    select: true,
  });
  // Switching from closedStage to suspendedStage auto-suspends closedStage and sets suspendedStage.resumeWorkspaceId = closedStage.workspaceId.
  const suspendedStage = await store.create({
    sessionId: SESSION,
    horizon: "stage",
    goal: "Pauseable side mission",
    parentWorkspaceId: closedParent.workspaceId,
    checklist: ["Scout nearby cavern"],
    exitCriterion: "Cavern mapped",
    switchKind: "prerequisite",
    switchReason: "preempt for side mission",
    select: true,
  });
  assert.equal(suspendedStage.resumeWorkspaceId, closedStage.workspaceId);
  await store.update({
    sessionId: SESSION,
    workspaceId: suspendedStage.workspaceId,
    expectedRevision: suspendedStage.revision,
    operationId: "op_setup_suspended",
    setDetour: { reason: "resupply", note: "fetch torches" },
    addConstraints: [{ text: "keep exit clear", appliesWhen: "inside cavern", revisitWhen: "cavern mapped" }],
  });
  // Close both closedStage and closedParent so suspendedStage holds dangling refs to closed workspaces.
  const closedStageCurrent = await store.get(SESSION, closedStage.workspaceId);
  await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: closedStage.workspaceId,
    expectedRevision: closedStageCurrent!.revision,
    operationId: "op_close_stage",
    lifecycle: "closed",
  });
  await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: closedParent.workspaceId,
    expectedRevision: closedParent.revision,
    operationId: "op_close_parent",
    lifecycle: "closed",
  });
  // Switching from suspendedStage to activeStage auto-suspends suspendedStage and sets activeStage.resumeWorkspaceId = suspendedStage.workspaceId.
  const activeStage = await store.create({
    sessionId: SESSION,
    horizon: "stage",
    goal: "Smelt iron ingots",
    parentWorkspaceId: project.workspaceId,
    exitCriterion: "6 iron ingots smelted",
    switchKind: "prerequisite",
    switchReason: "smelt iron before continuing",
    checklist: ["Fetch raw iron from furnace", "Smelt 6 ingots"],
    select: true,
  });
  assert.equal(activeStage.resumeWorkspaceId, suspendedStage.workspaceId);
  await store.update({
    sessionId: SESSION,
    workspaceId: activeStage.workspaceId,
    expectedRevision: 1,
    operationId: "op_add_finding",
    addFindings: [{ statement: "4 raw iron observed in furnace", kind: "extracted" }],
    addPendingQueries: ["check fuel supply"],
    addDecisionRefs: ["dec_1"],
    addArtifactRefs: ["art_1"],
  });
  // Stage and publish a distillation candidate (populates coverage + published operations), then stage another pending candidate.
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: activeStage.workspaceId,
    expectedRevision: 2,
    operationId: "op_distill_pub",
    draft: draftOf({
      workspaceId: activeStage.workspaceId,
      expectedRevision: 2,
      summary: "Smelt iron ingots",
    }) as never,
  });
  await publishOf(store, SESSION, activeStage.workspaceId, "op_distill_pub");
  await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: activeStage.workspaceId,
    expectedRevision: 3,
    operationId: "op_distill_pending",
    draft: draftOf({
      workspaceId: activeStage.workspaceId,
      expectedRevision: 3,
      summary: "Pending draft",
      findings: [],
    }) as never,
  });

  // Same-session carry-over is a no-op.
  assert.equal(await store.carryOverSession?.(SESSION, SESSION), 0);

  // Carry-over copies open project, suspended stage, and active open stage; skips closed ones.
  const count = await store.carryOverSession?.(SESSION, NEXT_SESSION);
  assert.equal(count, 3);

  const carriedActive = await store.getActive(NEXT_SESSION);
  assert.ok(carriedActive !== null);
  assert.equal(carriedActive.workspaceId, activeStage.workspaceId);
  assert.equal(carriedActive.sessionId, NEXT_SESSION);
  assert.equal(carriedActive.parentWorkspaceId, project.workspaceId);
  assert.equal(carriedActive.resumeWorkspaceId, suspendedStage.workspaceId);
  assert.equal(carriedActive.findings.length, 2);
  assert.equal(carriedActive.findings[0]!.statement, "4 raw iron observed in furnace");
  // All session-local fields are cleared.
  assert.deepEqual(carriedActive.pendingQueries, []);
  assert.deepEqual(carriedActive.decisionRefs, []);
  assert.deepEqual(carriedActive.artifactRefs, []);
  assert.equal(carriedActive.coverage, undefined);
  assert.equal(carriedActive.releaseCandidates, undefined);
  assert.equal(
    await store.hasPublishedOperation(NEXT_SESSION, activeStage.workspaceId, "op_distill_pub"),
    false
  );
  assert.equal(
    await store.getCandidate(NEXT_SESSION, activeStage.workspaceId, "op_distill_pending"),
    null
  );

  // Suspended stage is preserved as suspended with detour + constraints, and dangling refs to closed workspaces are pruned.
  const carriedSuspended = await store.get(NEXT_SESSION, suspendedStage.workspaceId);
  assert.ok(carriedSuspended !== null);
  assert.equal(carriedSuspended.lifecycle, "suspended");
  assert.equal(carriedSuspended.detour?.reason, "resupply");
  assert.equal(carriedSuspended.constraints.length, 1);
  assert.equal(carriedSuspended.parentWorkspaceId, undefined);
  assert.equal(carriedSuspended.resumeWorkspaceId, undefined);

  const carriedProject = await store.get(NEXT_SESSION, project.workspaceId);
  assert.ok(carriedProject !== null);
  assert.equal(carriedProject.horizon, "project");
  assert.equal(carriedProject.milestones?.length, 2);

  assert.equal(await store.get(NEXT_SESSION, closedStage.workspaceId), null);
  assert.equal(await store.get(NEXT_SESSION, closedParent.workspaceId), null);

  // Deep-clone isolation: mutating carried workspace does not mutate source session.
  await store.update({
    sessionId: NEXT_SESSION,
    workspaceId: activeStage.workspaceId,
    expectedRevision: carriedActive.revision,
    operationId: "op_mutate_next",
    addFindings: [{ statement: "new-session finding", kind: "extracted" }],
  });
  const sourceAfter = await store.get(SESSION, activeStage.workspaceId);
  assert.equal(sourceAfter?.findings.length, 2);

  // Calling carryOverSession again when target already has workspaces is a safe no-op.
  assert.equal(await store.carryOverSession?.(SESSION, NEXT_SESSION), 0);

  // All-closed source session carries 0 workspaces and leaves target active empty.
  const ONLY_CLOSED = "ses_only_closed" as SessionId;
  const TARGET_FROM_CLOSED = "ses_from_closed" as SessionId;
  const solo = await store.create({ sessionId: ONLY_CLOSED, goal: "Done", select: true });
  await store.setLifecycle({
    sessionId: ONLY_CLOSED,
    workspaceId: solo.workspaceId,
    expectedRevision: 1,
    operationId: "op_close_solo",
    lifecycle: "closed",
  });
  assert.equal(await store.carryOverSession?.(ONLY_CLOSED, TARGET_FROM_CLOSED), 0);
  assert.equal(await store.getActive(TARGET_FROM_CLOSED), null);
});

test("carryOverSession is two-phase atomic and leaves target empty if a source record is corrupt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-ws-carry-corrupt-"));
  try {
    const persistence = createFileWorkingContextPersistence({ dataDir: dir });
    const store = createWorkingContextStore({ persistence });
    const SRC = "ses_src" as SessionId;
    const DST = "ses_dst" as SessionId;
    await store.create({ sessionId: SRC, goal: "Valid one", select: true });
    const second = await store.create({ sessionId: SRC, goal: "Will corrupt", select: false });
    await writeFile(
      join(dir, SRC, `${second.workspaceId}.json`),
      "{not-valid-json",
      "utf8"
    );
    await expectWorkspaceError(
      store.carryOverSession!(SRC, DST),
      "workspace_corrupt"
    );
    // Target must remain completely empty so no partial migration occurs.
    assert.deepEqual(await store.list(DST), []);
    assert.equal(await store.getActive(DST), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("project milestones auto-prune oldest dropped/done entries beyond 12 while keeping active approach target and failing when all 12 are open", async () => {
  const { store } = createTestStore();
  const SES = "ses_ms_prune" as SessionId;
  const project = await store.create({
    sessionId: SES,
    horizon: "project",
    goal: "Long survival run",
    milestones: Array.from({ length: 12 }, (_, i) => ({
      title: `Milestone ${i + 1}`,
    })),
    select: true,
  });
  let rev = project.revision;

  // All 12 open: adding a 13th must still reject with budget_exceeded + guidance.
  await assert.rejects(
    store.update({
      sessionId: SES,
      workspaceId: project.workspaceId,
      expectedRevision: rev,
      operationId: "op_ms_13_all_open",
      milestoneOps: [{ op: "add", title: "Milestone 13" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /milestones exceeds 12 entries/);
      assert.match(error.message, /done|drop/i);
      return true;
    }
  );

  // Mark ms_1 done (and pin it as approach.targetMilestoneId), mark ms_2 done, drop ms_3.
  const afterClose = await store.update({
    sessionId: SES,
    workspaceId: project.workspaceId,
    expectedRevision: rev,
    operationId: "op_ms_close_some",
    revisionReason: "ms_3 superseded",
    milestoneOps: [
      { op: "mark_done", id: "ms_1", evidence: "done 1" },
      { op: "mark_done", id: "ms_2", evidence: "done 2" },
      { op: "drop", id: "ms_3", note: "obsolete" },
    ],
    setApproach: {
      summary: "Keep ms_1 referenced while adding new milestones",
      targetMilestoneId: "ms_1",
      expectedStages: 2,
    },
  });
  rev = afterClose.revision;

  // Adding ms_13 and ms_14 must prune ms_3 (dropped first) then ms_2 (oldest unreferenced done),
  // never prune ms_1 (referenced by approach.targetMilestoneId), and keep monotonic IDs ms_13, ms_14.
  const afterAddTwo = await store.update({
    sessionId: SES,
    workspaceId: project.workspaceId,
    expectedRevision: rev,
    operationId: "op_ms_add_13_14",
    milestoneOps: [
      { op: "add", title: "Milestone 13" },
      { op: "add", title: "Milestone 14" },
    ],
  });
  rev = afterAddTwo.revision;
  const ids = (afterAddTwo.milestones ?? []).map((m) => m.id);
  assert.equal(ids.length, 12);
  assert.ok(ids.includes("ms_1"), "approach.targetMilestoneId must not be pruned");
  assert.ok(!ids.includes("ms_3"), "dropped milestone should prune first");
  assert.ok(!ids.includes("ms_2"), "oldest unreferenced done milestone should prune second");
  assert.ok(ids.includes("ms_13") && ids.includes("ms_14"), `expected ms_13 & ms_14 in ${ids.join(",")}`);

  // Adding ms_15 now has only ms_1 closed (protected by approach.targetMilestoneId) -> budget_exceeded.
  await expectWorkspaceError(
    store.update({
      sessionId: SES,
      workspaceId: project.workspaceId,
      expectedRevision: rev,
      operationId: "op_ms_add_15_protected",
      milestoneOps: [{ op: "add", title: "Milestone 15" }],
    }),
    "budget_exceeded"
  );
});

test("setDetour.resumeAnchorId mismatch lists available anchors or explains anc_* vs chk_*", async () => {
  const { store } = createTestStore();
  const SES = "ses_detour_hint" as SessionId;
  const stage = await store.create({
    sessionId: SES,
    horizon: "stage",
    goal: "Explore cave",
    checklist: ["Check east shaft"],
    select: true,
  });

  // Case 1: no anchors recorded yet.
  await assert.rejects(
    store.update({
      sessionId: SES,
      workspaceId: stage.workspaceId,
      expectedRevision: stage.revision,
      operationId: "op_detour_no_anchors",
      setDetour: { reason: "resupply", resumeAnchorId: "chk_1" },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /does not match a recorded anchor/);
      assert.match(error.message, /no anchors recorded/i);
      assert.match(error.message, /anc_\*/);
      return true;
    }
  );

  // Case 2: anchors exist -> error lists recorded anchor IDs.
  const withAnchors = await store.update({
    sessionId: SES,
    workspaceId: stage.workspaceId,
    expectedRevision: stage.revision,
    operationId: "op_add_anchors",
    addAnchors: [{ label: "Portal", location: "(0,64,0)" }, { label: "Bridge", location: "(140,65,130)" }],
  });
  await assert.rejects(
    store.update({
      sessionId: SES,
      workspaceId: stage.workspaceId,
      expectedRevision: withAnchors.revision,
      operationId: "op_detour_wrong_id",
      setDetour: { reason: "resupply", resumeAnchorId: "chk_1" },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /anc_1/);
      assert.match(error.message, /anc_2/);
      return true;
    }
  );
});

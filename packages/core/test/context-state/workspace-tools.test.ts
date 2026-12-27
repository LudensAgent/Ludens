import assert from "node:assert/strict";
import test from "node:test";

import {
  createContextManagementPackage,
  createWorkspaceTools,
} from "@ludensagent/core/context-state/workspace-tools.ts";
import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state/workspace-store.ts";
import {
  CONTEXT_MANAGEMENT_PACKAGE_ID,
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContext,
  type WorkingContextLimits,
} from "@ludensagent/core/context-state/workspace-types.ts";
import {
  mergeNoActiveWorkspaceFocus,
  mergeWorkingContextFocus,
} from "@ludensagent/core/context-state/workspace-overview.ts";
import { createToolPackageCatalog } from "@ludensagent/core/tool-packages/catalog.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { validateToolArguments } from "@ludensagent/core/tools/validation.ts";
import { createClock } from "../session/helpers.ts";
import { testContext } from "../tools/helpers.ts";

const SESSION = "ses_1";

function createIdFactory() {
  const counts = new Map<string, number>();
  return (prefix: "ws" | "wf" | "wc" | "dc"): string => {
    const next = (counts.get(prefix) ?? 0) + 1;
    counts.set(prefix, next);
    return `${prefix}_${next}`;
  };
}

function toolOf(
  limits: Partial<WorkingContextLimits> = {}
): { tool: RegisteredTool; store: ReturnType<typeof createWorkingContextStore> } {
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    limits: limits,
    clock: createClock(),
    generateId: createIdFactory(),
  });
  const [tool] = createWorkspaceTools({
    store,
    limits: { ...DEFAULT_WORKING_CONTEXT_LIMITS, ...limits },
  });
  return { tool, store };
}

function contextOf(toolCallId: string) {
  return {
    ...testContext(),
    sessionId: SESSION,
    toolCallId,
  };
}

function parsed(result: { content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

test("workspace tool declares, reaffirms, clears and replaces a project approach", async () => {
  const { tool } = toolOf();
  const schema = {
    type: "object", required: ["summary"], additionalProperties: false,
    properties: {
      summary: { type: "string", minLength: 1, maxLength: 400 }, targetMilestoneId: { type: "string" },
      expectedStages: { type: "integer", minimum: 1 }, revisitWhen: { type: "string", minLength: 1, maxLength: 400 },
    },
  };
  assert.partialDeepStrictEqual(tool.parameters.properties, {
    approach: schema, setApproach: { oneOf: [schema, { type: "null" }] }, reaffirmApproach: { type: "boolean" },
  });
  const declaration = { summary: "Observe the site", targetMilestoneId: "ms_1", expectedStages: 2, revisitWhen: "Access changes" };
  const approach = { ...declaration, id: "app_1", declaredAt: 1001 };
  const update = { operation: "update", workspaceId: "ws_1" };
  for (const [label, args, expected] of [
    ["declare", { operation: "create", horizon: "project", milestones: ["Map"], approach: declaration }, approach],
    ["reaffirm", { ...update, expectedRevision: 1, reaffirmApproach: true }, { ...approach, reaffirmedAt: 1002 }],
    ["clear", { ...update, expectedRevision: 2, setApproach: null }, undefined],
    ["replace", { ...update, expectedRevision: 3, setApproach: { summary: "Review the map" } },
      { id: "app_2", declaredAt: 1004, summary: "Review the map" }],
  ] as const) {
    assert.deepEqual(validateToolArguments(tool.parameters, args), [], label);
    const result = await tool.handler(args, contextOf(label));
    assert.equal(result.status, "completed", `${label}: ${result.content}`);
    const read = await tool.handler({ operation: "read", workspaceId: "ws_1" }, contextOf("read"));
    assert.deepEqual(parsed(read).approach, expected, label);
  }
});

test("workspace tool rejects invalid approach arguments and misplaced actions", async () => {
  const { tool } = toolOf();
  const create = { operation: "create", horizon: "project" };
  const update = { operation: "update", workspaceId: "ws_1", expectedRevision: 1 };
  const valid = { summary: "Survey" };
  await tool.handler(create, contextOf("project"));
  for (const [label, args] of [
    ["create with null", { ...create, approach: null }], ["create with array", { ...create, approach: [] }],
    ["missing summary", { ...create, approach: {} }], ["non-text summary", { ...update, setApproach: { summary: 1 } }],
    ["invalid declaration", { ...update, setApproach: false }], ["invalid estimate", { ...update, setApproach: { ...valid, expectedStages: "2" } }],
    ["invalid target", { ...update, setApproach: { ...valid, targetMilestoneId: 1 } }],
    ["invalid condition", { ...create, approach: { ...valid, revisitWhen: false } }],
    ["read-only ID", { ...update, setApproach: { ...valid, id: "app_9" } }],
    ["invalid reaffirm", { ...update, reaffirmApproach: "yes" }], ["conflicting actions", { ...update, setApproach: null, reaffirmApproach: true }],
    ["update field on create", { ...create, setApproach: valid }], ["reaffirm on read", { operation: "read", reaffirmApproach: true }],
    ["create field on update", { ...update, summary: "Edit", approach: valid }],
  ] as const) {
    const result = await tool.handler(args, contextOf(label));
    assert.equal(result.metadata?.errorCode, "invalid_request", `${label}: ${result.content}`);
  }
  for (const horizon of ["stage", undefined]) {
    const projectOnly = "approach is only supported on horizon:'project' workspaces";
    const rejected = await tool.handler({ operation: "create", horizon, approach: valid }, contextOf("misplaced"));
    assert.equal(parsed(rejected).message, projectOnly, `create ${horizon}`);
    const other = await tool.handler({ operation: "create", horizon }, contextOf("other"));
    for (const change of [{ setApproach: valid }, { setApproach: null }, { reaffirmApproach: true }]) {
      const result = await tool.handler({ ...update, workspaceId: parsed(other).workspaceId, ...change }, contextOf("invalid"));
      assert.equal(parsed(result).message, projectOnly, `${horizon}: ${JSON.stringify(change)}`);
    }
  }
  const read = await tool.handler({ operation: "read", workspaceId: "ws_1" }, contextOf("read"));
  assert.equal(parsed(read).revision, 1);
  assert.equal(parsed(read).approach, undefined);
});

test("the workspace tool accepts stage goal kinds and clears them on update", async () => {
  const { tool } = toolOf();
  const fields = tool.parameters.properties as Record<string, { description?: string }>;
  assert.equal(fields.goalKind?.description,
    "Optional mutually exclusive stage activity kind (exploration, gathering, construction, production, combat, general) selecting one runtime ledger: use exploration for discovering unknown regions, landmarks, structures, or routes; use gathering (with needs) when prospecting for or harvesting raw materials, even at new sites.");
  for (const kind of ["exploration", "gathering", "construction", "production", "combat", "general"]) {
    assert.deepEqual(validateToolArguments(tool.parameters, { operation: "create", goalKind: kind }), [], kind);
  }
  for (const [label, args, expected] of [
    ["create", { operation: "create", horizon: "stage", goalKind: "exploration" }, "exploration"],
    ["update", { operation: "update", workspaceId: "ws_1", expectedRevision: 1, goalKind: "production" }, "production"],
    ["clear", { operation: "update", workspaceId: "ws_1", expectedRevision: 2, goalKind: null }, undefined],
  ] as const) {
    assert.deepEqual(validateToolArguments(tool.parameters, args), [], label);
    const receipt = await tool.handler(args, contextOf(label));
    assert.equal(receipt.status, "completed", label);
    assert.equal(parsed(receipt).goalKind, expected, label);
    const read = await tool.handler({ operation: "read" }, contextOf(`read_${label}`));
    assert.equal(parsed(read).goalKind, expected, label);
  }
  for (const [label, args] of [
    ["null on create", { operation: "create", goalKind: null }],
    ["unknown kind", { operation: "update", workspaceId: "ws_1", expectedRevision: 3, goalKind: "other" }],
  ] as const) {
    assert.equal((await tool.handler(args, contextOf(label))).metadata?.errorCode, "invalid_request", label);
  }
  assert.ok(validateToolArguments(tool.parameters, { operation: "create", goalKind: "other" }).length);
});

test("runs create, read, select, update, suspend, close, and list", async () => {
  const { tool } = toolOf();
  const created = await tool.handler(
    { operation: "create", taskRef: "task_1", summary: "initial" },
    contextOf("call_create")
  );
  assert.equal(created.status, "completed");
  const workspace = parsed(created);
  assert.equal(workspace.workspaceId, "ws_1");
  assert.equal(workspace.revision, 1);
  assert.equal(created.metadata?.operation, "create");
  assert.equal(created.metadata?.revision, 1);

  const active = await tool.handler(
    { operation: "read" },
    contextOf("call_read")
  );
  assert.equal(active.status, "completed");
  assert.equal(parsed(active).workspaceId, "ws_1");

  const listed = await tool.handler(
    { operation: "list" },
    contextOf("call_list")
  );
  assert.equal(listed.status, "completed");
  const summaries = parsed(listed).workspaces as Array<Record<string, unknown>>;
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].workspaceId, "ws_1");

  const updated = await tool.handler(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addFindings: [
        {
          statement: "The ground is flat",
          kind: "extracted",
          evidenceRefs: ["world:site"],
        },
      ],
      addUncertainties: ["Water unknown"],
    },
    contextOf("call_update")
  );
  assert.equal(updated.status, "completed");
  const updatedReceipt = parsed(updated);
  assert.equal(updatedReceipt.ok, true);
  assert.equal(updatedReceipt.operation, "update");
  assert.equal(updatedReceipt.revision, 2);
  assert.deepEqual(updatedReceipt.counts, {
    findings: 1,
    constraints: 0,
    uncertainties: 1,
  });
  assert.equal(updatedReceipt.findings, undefined, "write receipt stays compact");

  const readAfterUpdate = await tool.handler(
    { operation: "read", workspaceId: "ws_1" },
    contextOf("call_read_after_update")
  );
  assert.equal(readAfterUpdate.status, "completed");
  assert.equal(
    (parsed(readAfterUpdate).findings as unknown[]).length,
    1
  );

  const retried = await tool.handler(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      summary: "must not apply",
    },
    contextOf("call_update")
  );
  assert.equal(retried.status, "completed");
  assert.equal(parsed(retried).revision, 2);
  const readAfterRetry = await tool.handler(
    { operation: "read", workspaceId: "ws_1" },
    contextOf("call_read_after_retry")
  );
  assert.equal(parsed(readAfterRetry).summary, "initial");

  const stale = await tool.handler(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      summary: "stale",
    },
    contextOf("call_stale")
  );
  assert.equal(stale.status, "failed");
  assert.equal(stale.metadata?.errorCode, "revision_conflict");

  const noChange = await tool.handler(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 2,
    },
    contextOf("call_noop")
  );
  assert.equal(noChange.status, "failed");
  assert.equal(noChange.metadata?.errorCode, "invalid_request");

  const suspended = await tool.handler(
    {
      operation: "suspend",
      workspaceId: "ws_1",
      expectedRevision: 2,
    },
    contextOf("call_suspend")
  );
  assert.equal(suspended.status, "completed");
  assert.equal(parsed(suspended).lifecycle, "suspended");
  const noActive = await tool.handler(
    { operation: "read" },
    contextOf("call_read_none")
  );
  assert.equal(noActive.status, "failed");
  assert.equal(noActive.metadata?.errorCode, "no_active_workspace");

  const selected = await tool.handler(
    { operation: "select", workspaceId: "ws_1" },
    contextOf("call_select")
  );
  assert.equal(selected.status, "completed");

  const closed = await tool.handler(
    {
      operation: "close",
      workspaceId: "ws_1",
      expectedRevision: 3,
    },
    contextOf("call_close")
  );
  assert.equal(closed.status, "completed");
  assert.equal(parsed(closed).lifecycle, "closed");
  const readClosed = await tool.handler(
    { operation: "read", workspaceId: "ws_1" },
    contextOf("call_read_closed")
  );
  assert.equal(readClosed.status, "completed");
  const updateClosed = await tool.handler(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 4,
      summary: "late",
    },
    contextOf("call_late")
  );
  assert.equal(updateClosed.status, "failed");
  assert.equal(updateClosed.metadata?.errorCode, "workspace_closed");
});

test("rejects invalid operations and arguments with bounded evidence", async () => {
  const { tool } = toolOf({
    maxSummaryChars: 5,
    maxFindings: 1,
  });
  const unknown = await tool.handler(
    { operation: "unknown" },
    contextOf("call_unknown")
  );
  assert.equal(unknown.status, "failed");
  assert.equal(unknown.metadata?.errorCode, "invalid_request");

  const badSummary = await tool.handler(
    { operation: "create", summary: 1 },
    contextOf("call_bad_summary")
  );
  assert.equal(badSummary.status, "failed");
  assert.equal(badSummary.metadata?.errorCode, "invalid_request");

  const badRevision = await tool.handler(
    { operation: "update", workspaceId: "ws_1", expectedRevision: 0 },
    contextOf("call_bad_revision")
  );
  assert.equal(badRevision.status, "failed");
  assert.equal(badRevision.metadata?.errorCode, "invalid_request");

  await tool.handler(
    { operation: "create", summary: "ok" },
    contextOf("call_create")
  );
  for (const [label, input] of [
    ["invalid lifecycle", { operation: "update", lifecycle: "archived" }],
    ["invalid close summary", { operation: "close", summary: 3 }],
    ["invalid close checklist", { operation: "close", checklistOps: [] }],
  ] as const) {
    const result = await tool.handler({ workspaceId: "ws_1", expectedRevision: 1, ...input }, contextOf(label));
    assert.equal(result.metadata?.errorCode, "invalid_request", label);
  }
  const badFinding = await tool.handler(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addFindings: [{ statement: "x", kind: "guess" }],
    },
    contextOf("call_bad_finding")
  );
  assert.equal(badFinding.status, "failed");
  assert.equal(badFinding.metadata?.errorCode, "invalid_request");

  const tooLong = await tool.handler(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      summary: "too long",
    },
    contextOf("call_too_long")
  );
  assert.equal(tooLong.status, "failed");
  assert.equal(tooLong.metadata?.errorCode, "budget_exceeded");
  assert.ok(tooLong.content.length <= 1_200);
  assert.ok(JSON.stringify(tooLong.metadata).length <= 1_200);

  const missing = await tool.handler(
    { operation: "read", workspaceId: "ws_missing" },
    contextOf("call_missing")
  );
  assert.equal(missing.status, "failed");
  assert.equal(missing.metadata?.errorCode, "workspace_not_found");

  const invalidArgs = async (
    args: Record<string, unknown>,
    callId: string
  ): Promise<void> => {
    const result = await tool.handler(args, contextOf(callId));
    assert.equal(result.status, "failed", callId);
    assert.equal(
      result.metadata?.errorCode,
      "invalid_request",
      callId
    );
  };
  await invalidArgs({}, "call_no_operation");
  await invalidArgs({ operation: "select" }, "call_no_workspace");
  await invalidArgs(
    { operation: "update", workspaceId: "ws_1", expectedRevision: "x" },
    "call_bad_revision"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addUncertainties: "x",
    },
    "call_bad_uncertainties"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addUncertainties: [""],
    },
    "call_empty_uncertainty"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addFindings: {},
    },
    "call_findings_not_array"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addFindings: [1],
    },
    "call_finding_not_object"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addFindings: [{ kind: "extracted" }],
    },
    "call_finding_no_statement"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addFindings: [
        { statement: "x", kind: "extracted", evidenceRefs: "x" },
      ],
    },
    "call_finding_bad_refs"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addConstraints: {},
    },
    "call_constraints_not_array"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addConstraints: [1],
    },
    "call_constraint_not_object"
  );
  await invalidArgs(
    {
      operation: "update",
      workspaceId: "ws_1",
      expectedRevision: 1,
      addConstraints: [{ text: "" }],
    },
    "call_constraint_no_text"
  );
  await invalidArgs(
    { operation: "list", limit: 0 },
    "call_bad_limit"
  );
});

test("the management package describes the workspace tool", () => {
  const catalog = createToolPackageCatalog([
    createContextManagementPackage(),
  ]);
  const pkg = catalog.get(CONTEXT_MANAGEMENT_PACKAGE_ID);
  assert.ok(pkg !== undefined);
  assert.deepEqual(pkg.manifest.toolNames, [
    "context__workspace",
    "context__commit",
  ]);
  assert.equal(pkg.manifest.version, "1.0.0");
  const discovered = catalog.discover({ query: "context" });
  assert.equal(discovered.items[0].id, CONTEXT_MANAGEMENT_PACKAGE_ID);
  assert.equal(discovered.items[0].toolCount, 2);
  const index = catalog.read({
    packageId: CONTEXT_MANAGEMENT_PACKAGE_ID,
  });
  assert.equal(index.kind, "index");
  if (index.kind === "index") {
    assert.match(index.quickGuide, /context__workspace/);
    assert.match(index.quickGuide, /current-stage objective or project/);
    assert.match(index.quickGuide, /close the workspace when that stage finishes/);
    assert.ok(
      index.quickGuide.length <= 1_100,
      `expected compact quickGuide <= 1100 chars, got ${index.quickGuide.length}`
    );
    assert.deepEqual(index.toolNames, [
      "context__workspace",
      "context__commit",
    ]);
  }
});

test("the workspace tool advertises and applies checklist focus by id", async () => {
  const { tool, store } = toolOf();
  const { checklistOps } = tool.parameters.properties as {
    checklistOps: { items: Record<string, unknown>; description: string };
  };
  const activation = { op: "activate", id: "chk_2", note: "Repeat the measurement" };
  assert.deepEqual(validateToolArguments(checklistOps.items, activation), []);
  for (const description of [checklistOps.description, tool.description]) {
    assert.match(description, /\bactivate\b/i);
    assert.match(description, /\bfocus\b/i);
  }

  const { workspaceId } = await store.create({ sessionId: SESSION, checklist: ["Measure", "Verify"] });
  const update = { operation: "update", workspaceId, expectedRevision: 1 };
  const renamed = { op: "activate" as const, id: "chk_2", text: "Calibrate" };
  const batch = [{ op: "activate" as const, id: "chk_1" }, renamed];
  const rejected = await tool.handler({ ...update, checklistOps: batch }, contextOf("rename"));
  assert.equal(rejected.metadata?.errorCode, "invalid_request", rejected.content);
  assert.match(rejected.content, /activate.*text.*add.*drop.*revisionReason/);
  await assert.rejects(store.update({ sessionId: SESSION, workspaceId, operationId: "direct_rename", expectedRevision: 1, checklistOps: batch }),
    /activate.*text.*add.*drop.*revisionReason/);
  assert.equal((await store.get(SESSION, workspaceId))?.revision, 1);
  for (const [label, op, error] of [
    ["missing_id", { op: "activate" }, /id must be a non-empty string/],
    ["non_string_note", { op: "activate", id: "chk_1", note: 10 }, /note must be a string/],
    ["unknown_op", { op: "focus", id: "chk_1" }, /checklistOps\[0\]\.op is invalid/],
  ] as const) {
    const rejected = await tool.handler({ ...update, checklistOps: [op] }, contextOf(label));
    assert.equal(rejected.metadata?.errorCode, "invalid_request", label);
    assert.match(rejected.content, error, label);
  }
  const updated = await tool.handler({
    ...update, checklistOps: [{ op: "activate", id: "chk_1", text: "Measure" }, activation],
  }, contextOf("select_focus"));
  assert.equal(updated.status, "completed");
  assert.equal(parsed(updated).checklistProgress, "0/2 done");
  const workspace = await store.get(SESSION, workspaceId);
  assert.deepEqual(workspace?.checklist?.map(({ status, note }) => [status, note]), [
    ["pending", undefined], ["active", "Repeat the measurement"],
  ]);
});

test("create focuses the first stage step by default and respects explicit activation", async () => {
  for (const [label, args, statuses] of [
    ["activate", { activateFirst: true, checklist: ["Measure", "Verify"] }, ["active", "pending"]],
    ["disabled", { activateFirst: false, checklist: ["Measure", "Verify"] }, ["pending", "pending"]],
    ["default", { checklist: ["Measure", "Verify"] }, ["pending", "pending"]],
    ["stage default", { horizon: "stage", checklist: ["Measure", "Verify"] }, ["active", "pending"]],
    ["stage opt-out", { horizon: "stage", activateFirst: false, checklist: ["Measure", "Verify"] }, ["pending", "pending"]],
    ["empty", { activateFirst: true, checklist: [] }, []],
    ["absent", { activateFirst: true }, []],
  ] as const) {
    const { tool, store } = toolOf();
    const input = { operation: "create", ...args };
    assert.deepEqual(validateToolArguments(tool.parameters, input), [], label);
    const reply = await tool.handler(input, contextOf("create"));
    assert.equal(reply.status, "completed", label);
    const workspace = await store.getActive(SESSION);
    assert.deepEqual(workspace?.checklist?.map(item => item.status) ?? [], statuses, label);
  }
  const { tool, store } = toolOf();
  const invalid = await tool.handler({ operation: "create", activateFirst: "true" }, contextOf("invalid"));
  assert.equal(invalid.metadata?.errorCode, "invalid_request");
  await assert.rejects(store.create({ sessionId: SESSION, activateFirst: 1 as never }), /activateFirst/);
  assert.deepEqual(await store.list(SESSION), []);
});

test("omits Agent-authored constraints from tool schema and rejects constraints/addConstraints while allowing removeConstraintIds", async () => {
  const { store, tool } = toolOf();
  const fields = tool.parameters.properties as Record<string, unknown>;
  assert.equal("constraints" in fields, false, "constraints must not be advertised to Agent");
  assert.equal("addConstraints" in fields, false, "addConstraints must not be advertised to Agent");
  assert.equal("removeConstraintIds" in fields, true, "removeConstraintIds remains available for retiring legacy constraints");

  const project = await store.create({
    sessionId: SESSION,
    horizon: "project",
    constraints: [{ text: "Legacy constraint", appliesWhen: "old hazard", revisitWhen: "cleared" }],
  });
  const stage = await store.create({
    sessionId: SESSION,
    horizon: "stage",
    parentWorkspaceId: project.workspaceId,
  });

  for (const [label, args] of [
    ["create constraints", { operation: "create", horizon: "stage", constraints: [{ text: "Ban dig", appliesWhen: "cave", revisitWhen: "done" }] }],
    ["update addConstraints", { operation: "update", workspaceId: stage.workspaceId, expectedRevision: 1, addConstraints: [{ text: "Ban dig", appliesWhen: "cave", revisitWhen: "done" }] }],
    ["close addConstraints", { operation: "close", workspaceId: stage.workspaceId, expectedRevision: 1, promoteToParent: true, addConstraints: [{ text: "Ban dig", appliesWhen: "cave", revisitWhen: "done" }] }],
  ] as const) {
    const res = await tool.handler(args, contextOf(label));
    assert.equal(res.status, "failed", label);
    assert.equal(res.metadata?.errorCode, "invalid_request", label);
    assert.match(res.content, /Agent-authored workspace constraints are disabled.*addFindings/i, label);
  }
  assert.equal((await store.get(SESSION, stage.workspaceId))?.constraints.length, 0);
  assert.equal((await store.get(SESSION, project.workspaceId))?.constraints.length, 1);

  const retired = await tool.handler({
    operation: "close",
    workspaceId: stage.workspaceId,
    expectedRevision: 1,
    promoteToParent: true,
    removeConstraintIds: [project.constraints[0]!.id],
  }, contextOf("retire"));
  assert.equal(retired.status, "completed", retired.content);
  assert.deepEqual((await store.get(SESSION, project.workspaceId))?.constraints, []);
});

test("workspace update accepts constraint removal as its only change", async () => {
  const { store, tool } = toolOf();
  const workspace = await store.create({
    sessionId: SESSION, horizon: "project",
    constraints: [{ text: "Hold transfer", appliesWhen: "Link unstable", revisitWhen: "Connection restored" }],
  });
  const update = { operation: "update", workspaceId: workspace.workspaceId, expectedRevision: 1 };
  for (const [label, value] of [["empty list", []], ["empty ID", [""]], ["not an array", "id"]] as const) {
    const result = await tool.handler({ ...update, summary: "Pending", removeConstraintIds: value }, contextOf(label));
    assert.equal(result.metadata?.errorCode, "invalid_request", label);
  }
  const removal = { ...update, removeConstraintIds: [workspace.constraints[0].id] };
  assert.deepEqual(validateToolArguments(tool.parameters, removal), []);
  const result = await tool.handler(removal, contextOf("remove"));
  assert.equal(result.status, "completed", result.content);
  assert.deepEqual((await store.get(SESSION, workspace.workspaceId))?.constraints, []);
});

test("the tool schema accepts a representative update", () => {
  const { tool } = toolOf();
  const issues = validateToolArguments(tool.parameters, {
    operation: "update",
    workspaceId: "ws_1",
    expectedRevision: 1,
    addFindings: [
      {
        statement: "x",
        kind: "extracted",
        evidenceRefs: ["world:site"],
      },
    ],
    addUncertainties: ["water unknown"],
    addArtifactRefs: ["ctx-artifact:one"],
  });
  assert.deepEqual(issues, []);
});

test("dropping an unfinished item explains where revisionReason belongs", async () => {
  const { tool, store } = toolOf();
  const workspace = await store.create({ sessionId: SESSION, checklist: ["First", "Second"] });
  const drop = { op: "drop", id: "chk_2" };
  for (const [label, operation, checklistOps, message] of [
    ["missing reason", "update", [drop],
      "dropping an unfinished checklist item requires revisionReason as a top-level field on context__workspace, not inside checklistOps[0]."],
    ["misplaced reason", "update", [{ ...drop, revisionReason: "No longer needed" }],
      "Found revisionReason inside checklistOps[0]. Pass revisionReason as a top-level field on context__workspace."],
    ["misplaced reason on close", "close", [{ op: "mark_done", id: "chk_1" }, { ...drop, revisionReason: "" }],
      "Found revisionReason inside checklistOps[1]. Pass revisionReason as a top-level field on context__workspace."],
  ] as const) {
    const input = { operation, workspaceId: workspace.workspaceId, expectedRevision: 1, checklistOps };
    assert.deepEqual(validateToolArguments(tool.parameters, input), [], label);
    const result = await tool.handler(input, contextOf(label));
    assert.equal(result.status, "failed", label);
    assert.equal(result.metadata?.errorCode, "invalid_request", label);
    assert.equal(parsed(result).message, message, label);
    assert.deepEqual(await store.get(SESSION, workspace.workspaceId), workspace, label);
  }
});

test("close receipts identify the retained decision, pending items and missing top-level reason together", async () => {
  const { store } = toolOf();
  const stage = await store.create({ sessionId: SESSION, horizon: "stage", checklist: ["Review", "Verify"] });
  const call = { operation: "close", workspaceId: stage.workspaceId, checklistOps: [{ op: "drop", id: "chk_1" }] };
  for (const mode of ["fast", "deliberate"] as const) {
    const [tool] = createWorkspaceTools({
      store, limits: DEFAULT_WORKING_CONTEXT_LIMITS,
      currentFacts: () => ({ reasoningMode: mode }),
      deferFastUnfinishedStageClose: () => true,
    });
    const result = await tool.handler(call, contextOf(mode));
    const message = parsed(result).message as string;
    assert.equal(result.status, "failed", mode);
    assert.match(message, /chk_1.*top-level revisionReason/, mode);
    if (mode === "fast") {
      assert.match(message, /chk_2.*deliberate/, mode);
      const reason = await tool.handler({ ...call, revisionReason: "Changed objective" }, contextOf(mode));
      assert.doesNotMatch(reason.content, /missing|requires.*revisionReason/);
      assert.match(reason.content, /chk_1.*chk_2/);
    }
    assert.deepEqual(await store.get(SESSION, stage.workspaceId), stage, mode);
  }
});

test("update and close commit explicit stage changes together", async () => {
  const summary = "Measurements recorded";
  const evidence = "Reading was 12";
  const checklistOps = [{ op: "mark_done", id: "chk_1", evidence }];
  for (const [label, changes, expectedSummary, firstStatus] of [
    ["update", { operation: "update", lifecycle: "closed", checklistOps, summary }, summary, "done"],
    ["close both", { operation: "close", checklistOps, summary }, summary, "done"],
    ["close summary", { operation: "close", summary }, summary, "active"],
    ["close checklist", { operation: "close", checklistOps }, "Initial", "done"],
  ] as const) {
    const { tool, store } = toolOf();
    const parent = await store.create({ sessionId: SESSION, horizon: "project", milestones: ["Survey"] });
    const { workspaceId } = await store.create({
      sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId,
      parentMilestoneId: "ms_1", goal: "Survey", summary: "Initial", checklist: ["Measure", "Verify"],
      needs: [{ resource: "sample", quantity: 2 }],
    });
    const input = { ...changes, workspaceId, expectedRevision: 1, switchKind: "blocked", switchReason: "Access ended" };
    assert.deepEqual(validateToolArguments(tool.parameters, input), [], label);
    const stale = await tool.handler({ ...input, expectedRevision: 2 }, contextOf("stale"));
    assert.equal(stale.metadata?.errorCode, "revision_conflict", label);
    const invalid = await tool.handler({
      ...input, checklistOps: [...checklistOps, { op: "drop", id: "chk_2" }],
    }, contextOf("invalid"));
    assert.equal(invalid.metadata?.errorCode, "invalid_request", label);
    const active = await store.getActive(SESSION);
    assert.equal(active?.revision, 1, label);
    assert.equal(active?.summary, "Initial", label);
    assert.equal(active?.checklist?.[0]?.status, "active", label);

    const closed = await tool.handler(input, contextOf("finish"));
    assert.equal(closed.status, "completed", label);
    const receipt = parsed(closed);
    assert.equal(receipt.operation, changes.operation, label);
    assert.equal(receipt.revision, 2, label);
    assert.equal(receipt.lifecycle, "closed", label);
    assert.equal(typeof receipt.needsNote, firstStatus === "done" ? "string" : "undefined", label);
    const saved = await store.get(SESSION, workspaceId);
    assert.equal(saved?.summary, expectedSummary, label);
    assert.deepEqual(saved?.checklist?.map(item => item.status), [firstStatus, "pending"], label);
    assert.equal(saved?.checklist?.[0]?.evidence, firstStatus === "done" ? evidence : undefined, label);
    assert.equal(saved?.switchKind, "blocked", label);
    assert.equal(saved?.switchReason, "Access ended", label);
    assert.equal(await store.getActive(SESSION), null, label);
    assert.deepEqual(await store.get(SESSION, parent.workspaceId), parent, label);
    const replay = await tool.handler(input, contextOf("finish"));
    assert.deepEqual(parsed(replay), receipt, label);
    const late = await tool.handler({ operation: "update", workspaceId, expectedRevision: 2, summary: "Late" }, contextOf("late"));
    assert.equal(late.metadata?.errorCode, "workspace_closed", label);
  }
});

test("completion records the agent's report without promoting a projection or old evidence", async () => {
  const { tool } = toolOf();
  const { workspaceId } = parsed(await tool.handler({
    operation: "create", horizon: "stage", checklist: ["Measure output"], exitCriterion: "Observed 30",
  }, contextOf("create")));
  const report = "Expected 33 tomorrow";
  for (const [label, changes, expected] of [
    ["observed", [{ op: "mark_done", id: "chk_1", evidence: "Reading #1" }], "Reading #1"],
    ["reported", [{ op: "reopen", id: "chk_1" }, { op: "mark_done", id: "chk_1", text: report }], undefined],
  ] as const) {
    const args = { operation: "update", workspaceId, checklistOps: changes };
    assert.deepEqual(validateToolArguments(tool.parameters, args), [], label);
    const result = await tool.handler(args, contextOf(label));
    assert.equal(result.status, "completed", label);
    const saved: WorkingContext = JSON.parse((await tool.handler({ operation: "read", workspaceId }, contextOf("read"))).content);
    assert.equal(saved.checklist?.[0]?.text, "Measure output", label);
    assert.equal(saved.checklist?.[0]?.evidence, expected, label);
    if (!expected) assert.equal(saved.checklist?.[0]?.note, report, label);
    assert.match(String(parsed(result).completionBasis), /agent.report.*not verified/i, label);
  }
});

test("mark_done retains declared supply targets separately from completion evidence", async () => {
  const { tool, store } = toolOf();
  const { workspaceId } = await store.create({
    sessionId: SESSION, horizon: "stage", checklist: ["Prepare supplies"], needs: [{ resource: "ration", quantity: 4 }],
  });
  const reply = await tool.handler({
    operation: "update", workspaceId, expectedRevision: 1,
    checklistOps: [{ op: "mark_done", id: "chk_1", evidence: "Report received" }],
  }, contextOf("finish"));
  assert.equal(reply.status, "completed");
  assert.deepEqual(parsed(reply).declaredNeeds, [{ resource: "ration", quantity: 4 }]);
  assert.match(String(parsed(reply).needsNote), /observed.*overview/i);
  assert.equal((await store.get(SESSION, workspaceId))?.checklist?.[0]?.status, "done");
  const { needs } = tool.parameters.properties as { needs: { description: string } };
  assert.equal(needs.description, "Stage gathering/preparation or project standing reserve resource and target quantity, compared with carried and stored holdings.");
});

test("workspace tools declare session side effects and no permissions", () => {
  const { tool } = toolOf();
  assert.equal(tool.name, "context__workspace");
  assert.match(tool.description, /long-horizon project milestones.*bounded execution stage/);
  const properties = tool.parameters.properties as Record<
    string,
    { description?: string; maxLength?: number }
  >;
  assert.match(
    properties.goal?.description ?? "",
    /current-stage objective or project/
  );
  assert.match(properties.checklist?.description ?? "", /single stage only/);
  assert.match(
    properties.checklistOps?.description ?? "",
    /close the workspace and create a new one/
  );
  assert.match(properties.checklistOps?.description ?? "", /No update op/i);
  assert.equal(properties.currentMethod?.maxLength, 400);
  assert.match(properties.currentMethod?.description ?? "", /400/);
  assert.equal(properties.revisionReason?.maxLength, 400);
  assert.equal(properties.switchReason?.maxLength, 400);
  assert.equal(tool.sideEffect, "session");
  assert.deepEqual(tool.permissions, []);
  assert.equal(tool.availability, "available");
});

test("omitted expectedRevision resolves current revision for existing workspaces while explicit stale revisions still conflict", async () => {
  const { tool, store } = toolOf();
  const created = await store.create({
    sessionId: SESSION,
    horizon: "stage",
    goal: "Track ore",
    checklist: ["Inspect site"],
  });
  const bumped = await store.update({
    sessionId: SESSION,
    workspaceId: created.workspaceId,
    expectedRevision: 1,
    operationId: "bump_rev",
    summary: "Survey started",
  });
  assert.equal(bumped.revision, 2);

  const missingResult = await tool.handler(
    { operation: "update", workspaceId: "ws_missing", summary: "No rev" },
    contextOf("missing workspace")
  );
  assert.equal(missingResult.status, "failed");
  assert.equal(missingResult.metadata?.errorCode, "workspace_not_found");

  const staleResult = await tool.handler(
    { operation: "update", workspaceId: created.workspaceId, expectedRevision: 1, summary: "Stale rev" },
    contextOf("stale explicit revision")
  );
  assert.equal(staleResult.status, "failed");
  assert.equal(staleResult.metadata?.errorCode, "revision_conflict");

  for (const [label, args, expectedRevision, expectedLifecycle] of [
    [
      "update existing workspace without expectedRevision",
      { operation: "update", workspaceId: created.workspaceId, summary: "Auto rev" },
      3,
      "open",
    ],
    [
      "suspend existing workspace without expectedRevision",
      { operation: "suspend", workspaceId: created.workspaceId, switchKind: "blocked", switchReason: "Wait" },
      4,
      "suspended",
    ],
    [
      "close existing workspace without expectedRevision",
      { operation: "close", workspaceId: created.workspaceId },
      5,
      "closed",
    ],
  ] as const) {
    const result = await tool.handler(args, contextOf(label));
    assert.equal(result.status, "completed", `${label}: ${result.content}`);
    const body = parsed(result);
    assert.equal(body.revision, expectedRevision, label);
    assert.equal(body.lifecycle, expectedLifecycle, label);
  }
});

test("read finds historical notes beyond the latest preview with exact evidence and page boundaries", async () => {
  const { tool, store } = toolOf();
  const project = await store.create({ sessionId: SESSION, horizon: "project", goal: "Measure" });
  const workspaceId = project.workspaceId;
  const original = "Gate closed. " + "Check the report. ".repeat(12) + "Access gate #42";
  const addFindings = [
    { statement: original, kind: "extracted", evidenceRefs: ["report:23"], applicability: ["before dusk"] },
    { statement: "Gate unconfirmed", kind: "inferred" },
    { statement: "Access may change", kind: "inferred" },
  ];
  await tool.handler({ operation: "update", workspaceId, addFindings }, contextOf("record"));
  const parentProject = await store.getActive(SESSION);
  assert.ok(parentProject);
  const stage = await store.create({ sessionId: SESSION, horizon: "stage", parentWorkspaceId: workspaceId });
  const { stateBody } = mergeWorkingContextFocus({}, stage, undefined, { parentProject });
  assert.match(stateBody!, /historical.*findingQuery/i);
  assert.match(stateBody!, /inferred.*uncited/);
  assert.doesNotMatch(stateBody!, /#42/);
  for (const [findingQuery, findingPage, statement, next] of [
    ["GATE", 1, "Gate unconfirmed", 2], ["gate", 2, original, undefined],
    ["wf_1", 1, original, undefined], ["report:23", 1, original, undefined],
    ["elsewhere", 1, undefined, undefined],
  ] as const) {
    const args = { operation: "read", workspaceId, findingQuery, findingPage, limit: 1 };
    assert.deepEqual(validateToolArguments(tool.parameters, args), []);
    const result = await tool.handler(args, contextOf("query"));
    const view = JSON.parse(result.content);
    assert.equal(result.status, "completed", result.content);
    assert.equal(view.nextFindingPage, next, findingQuery);
    assert.deepEqual(view.findings.map((f: { statement: string }) => f.statement), statement ? [statement] : [], findingQuery);
    if (statement === original) assert.partialDeepStrictEqual(view.findings[0], addFindings[0]);
    assert.equal(view.checklist, undefined);
  }
  for (const args of [
    { operation: "read", findingPage: 2 }, { operation: "update", findingQuery: "abc", summary: "bad" },
    { operation: "read", draftOnly: true, findingQuery: "abc" }, { operation: "read", findingQuery: " " },
  ]) assert.equal((await tool.handler({ workspaceId, ...args }, contextOf("invalid"))).status, "failed");
  assert.deepEqual(await store.get(SESSION, workspaceId), parentProject);
});

test("fast planning deferral keeps a reviewable proposal across sessions without opening a stage", async () => {
  const { store } = toolOf();
  const project = await store.create({ sessionId: SESSION, horizon: "project", goal: "Review" });
  let deferred = 0;
  const [fast] = createWorkspaceTools({
    store, limits: DEFAULT_WORKING_CONTEXT_LIMITS, currentFacts: () => ({ reasoningMode: "fast" }),
    deferSameRunStageCreate: () => true, onFastStageBoundaryDeferred: () => { deferred++; },
  });
  const proposal = {
    operation: "create", horizon: "stage", parentWorkspaceId: project.workspaceId,
    goal: "Survey #154", checklist: ["Check entry", "Verify access"], exitCriterion: "Record access",
  };
  const first = await fast.handler(proposal, contextOf("one"));
  assert.equal(first.status, "failed");
  assert.match(first.content, /No active stage.*draft.*ws_1/i);
  assert.equal((await fast.handler({ ...proposal, goal: "Retry" }, contextOf("two"))).status, "failed");
  assert.equal(deferred, 2);

  const resumed = { ...contextOf("inspect"), sessionId: "ses_2", runId: "run_2" };
  await store.carryOverSession!(SESSION, resumed.sessionId);
  const [review] = createWorkspaceTools({ store, limits: DEFAULT_WORKING_CONTEXT_LIMITS });
  const carried = await store.getActive(resumed.sessionId);
  assert.ok(carried);
  assert.equal(carried.workspaceId, project.workspaceId);
  for (const focus of [
    mergeWorkingContextFocus({}, carried),
    mergeNoActiveWorkspaceFocus({}, undefined, { parentProject: carried }),
  ]) {
    assert.match([focus.stateBody, focus.stateSummary].join(" "), /draft.*not executed.*Survey #154/i);
  }
  const inspect = { operation: "read", workspaceId: project.workspaceId, draftOnly: true };
  assert.deepEqual(validateToolArguments(review.parameters, inspect), []);
  assert.deepEqual(parsed(await review.handler(inspect, resumed)).request, proposal);
  assert.equal((await store.list(resumed.sessionId)).length, 1);
  assert.equal((await review.handler(inspect, { ...resumed, sessionId: "ses_3" })).status, "failed");
  assert.equal((await review.handler(proposal, { ...resumed, toolCallId: "explicit" })).status, "completed");
  assert.equal((await store.getActive(resumed.sessionId))?.goal, "Survey #154");
  assert.match((await review.handler(inspect, resumed)).content, /No deferred draft/);
});

test("stage creation clears only the explicit or unambiguous project's draft after success", async () => {
  for (const [scope, horizon, expectedDraft] of [
    ["explicit", undefined, undefined],
    ["single", "stage", undefined],
    ["single", undefined, undefined],
    ["active", "stage", undefined],
    ["ambiguous", "stage", "Survey"],
  ] as const) {
    const label = `${scope}, horizon=${horizon}`;
    const { store, tool } = toolOf({ maxStageChecklistItems: 1 });
    const { workspaceId } = await store.create({ sessionId: SESSION, horizon: "project", select: scope === "active" });
    const [fast] = createWorkspaceTools({
      store, limits: DEFAULT_WORKING_CONTEXT_LIMITS, currentFacts: () => ({ reasoningMode: "fast" }),
      deferSameRunStageCreate: () => true, onFastStageBoundaryDeferred: () => {},
    });
    const parentWorkspaceId = scope === "explicit" ? workspaceId : undefined;
    const request = {
      operation: "create", goal: "Survey", parentWorkspaceId,
      ...(horizon === undefined ? {} : { horizon }),
    };
    const deferred = await fast.handler(request, contextOf("defer"));
    assert.match(deferred.content, /Unexecuted draft stored/, label);
    if (scope !== "single") await store.create({ sessionId: SESSION, horizon: "project", select: false });
    const next = { ...contextOf("create"), runId: "run_2" };
    const failed = await tool.handler({ ...request, horizon: "stage", checklist: ["A", "B"] }, { ...next, toolCallId: "invalid" });
    assert.equal(failed.status, "failed", label);
    assert.equal((await store.get(SESSION, workspaceId))?.lastDeferredStage?.label, "Survey", label);
    const result = await tool.handler(request, next);
    assert.equal(result.status, "completed", `${label}: ${result.content}`);
    const stage = await store.getActive(SESSION);
    assert.equal(stage?.goal, "Survey", label);
    assert.equal(stage.parentWorkspaceId, parentWorkspaceId, label);
    const project = await store.get(SESSION, workspaceId);
    assert.ok(project, label);
    if (expectedDraft === undefined) assert.equal(project.lastDeferredStage, undefined, label);
    else assert.equal(project.lastDeferredStage?.label, expectedDraft, label);
  }
});

test("project drafts survive suspension and are discarded on close with or without a content update", async () => {
  for (const [label, close] of [
    ["lifecycle only", { operation: "close" }],
    ["with summary", { operation: "update", lifecycle: "closed", summary: "Reviewed" }],
  ] as const) {
    const { store, tool } = toolOf();
    const { workspaceId } = await store.create({ sessionId: SESSION, horizon: "project" });
    await store.update({
      sessionId: SESSION, workspaceId, expectedRevision: 1, operationId: "defer",
      deferStage: { label: "Survey", request: { operation: "create", horizon: "stage", goal: "Survey" } },
    });
    const suspended = await store.setLifecycle({
      sessionId: SESSION, workspaceId, expectedRevision: 2, operationId: "pause", lifecycle: "suspended",
    });
    assert.equal(suspended.lastDeferredStage?.label, "Survey", label);
    const result = await tool.handler({ ...close, workspaceId, expectedRevision: 3 }, contextOf("close"));
    assert.equal(result.status, "completed", `${label}: ${result.content}`);
    const closed = await store.get(SESSION, workspaceId);
    assert.equal(closed?.lifecycle, "closed", label);
    assert.equal(closed.lastDeferredStage, undefined, label);
  }
});

test("a deferred draft can be scoped after an ambiguous attempt, cancelled and explicitly cleared", async () => {
  const { store } = toolOf();
  const [fast] = createWorkspaceTools({
    store, limits: DEFAULT_WORKING_CONTEXT_LIMITS, currentFacts: () => ({ reasoningMode: "fast" }),
    deferSameRunStageCreate: () => true, onFastStageBoundaryDeferred: () => {},
  });
  const first = await store.create({ sessionId: SESSION, horizon: "project", goal: "North", select: false });
  const second = await store.create({ sessionId: SESSION, horizon: "project", goal: "South", select: false });
  const request = { operation: "create", horizon: "stage", goal: "Survey" };
  assert.match((await fast.handler(request, contextOf("ambiguous"))).content, /Draft not saved/);
  for (const { workspaceId } of [first, second]) {
    const proposal = { ...request, parentWorkspaceId: workspaceId };
    const deferred = await fast.handler(proposal, contextOf("draft-" + workspaceId));
    assert.match(deferred.content, /Unexecuted draft stored/, workspaceId);
    const inspect = { operation: "read", workspaceId, draftOnly: true };
    assert.deepEqual(parsed(await fast.handler(inspect, contextOf("read"))).request, proposal);
  }
  const before = await store.get(SESSION, first.workspaceId);
  assert.ok(before);
  const aborted = await fast.handler(
    { ...request, parentWorkspaceId: first.workspaceId, goal: "Cancelled" },
    { ...contextOf("abort"), signal: AbortSignal.abort() },
  );
  assert.match(aborted.content, /cancel/i);
  assert.deepEqual(await store.get(SESSION, first.workspaceId), before);
  const clear = { operation: "update", workspaceId: first.workspaceId, clearDraft: true, expectedRevision: before.revision };
  assert.deepEqual(validateToolArguments(fast.parameters, clear), []);
  const cleared = await fast.handler(clear, contextOf("clear"));
  assert.equal(cleared.status, "completed", cleared.content);
  const read = await fast.handler({ operation: "read", workspaceId: first.workspaceId, draftOnly: true }, contextOf("gone"));
  assert.match(read.content, /No deferred draft/);
  assert.equal((await store.get(SESSION, first.workspaceId))?.goal, "North");
  const retry = await fast.handler({ ...request, parentWorkspaceId: first.workspaceId }, contextOf("retry"));
  assert.match(retry.content, /cleared/i);
  assert.equal((await store.get(SESSION, first.workspaceId))?.lastDeferredStage, undefined);
  assert.equal((await store.get(SESSION, second.workspaceId))?.lastDeferredStage?.label, "Survey");
  assert.equal((await store.list(SESSION)).length, 2);
});

test("a deferred draft for an explicit project does not suppress another active project's draft", async () => {
  const { store } = toolOf();
  const active = await store.create({ sessionId: SESSION, horizon: "project", goal: "North" });
  const [fast] = createWorkspaceTools({
    store, limits: DEFAULT_WORKING_CONTEXT_LIMITS, currentFacts: () => ({ reasoningMode: "fast" }),
    deferSameRunStageCreate: () => true, onFastStageBoundaryDeferred: () => {},
  });
  const request = { operation: "create", horizon: "stage" };
  const missing = await fast.handler({ ...request, parentWorkspaceId: "ws_missing" }, contextOf("missing"));
  assert.match(missing.content, /Draft not saved/);
  assert.equal((await store.get(SESSION, active.workspaceId))?.lastDeferredStage, undefined);
  const other = await store.create({ sessionId: SESSION, horizon: "project", goal: "South", select: false });
  await fast.handler({ ...request, parentWorkspaceId: other.workspaceId, goal: "B" }, contextOf("other"));
  const result = await fast.handler({ ...request, goal: "A" }, contextOf("implicit"));
  assert.match(result.content, /Unexecuted draft stored/);
  assert.equal((await store.get(SESSION, active.workspaceId))?.lastDeferredStage?.label, "A");
  assert.equal((await store.get(SESSION, other.workspaceId))?.lastDeferredStage?.label, "B");
  await store.create({ sessionId: SESSION, horizon: "stage", parentWorkspaceId: other.workspaceId, goal: "Revised B" });
  const parent = await store.get(SESSION, other.workspaceId);
  assert.ok(parent);
  assert.equal(parent.lastDeferredStage, undefined);
  assert.equal(parent.revision, 3);
  assert.equal((await store.get(SESSION, active.workspaceId))?.lastDeferredStage?.label, "A");
});

test("workspace tool escalates repeated same-run stage creation after fast stage close", async () => {
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
  });
  let deferredCount = 0;
  const [tool] = createWorkspaceTools({
    store,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
    currentFacts: () => ({ reasoningMode: "fast" }),
    deferSameRunStageCreate: () => true,
    onFastStageBoundaryDeferred: () => {
      deferredCount += 1;
    },
  });
  const stage = await store.create({
    sessionId: "ses_1",
    horizon: "stage",
    goal: "Complete stage 1",
    checklist: ["Step 1"],
  });
  const closed = await tool.handler(
    {
      operation: "close",
      workspaceId: stage.workspaceId,
      expectedRevision: stage.revision,
      checklistOps: [{ op: "mark_done", id: stage.checklist![0]!.id, evidence: "verified" }],
      summary: "Done",
    },
    contextOf("close-1")
  );
  assert.equal(closed.status, "completed");

  const firstCreate = await tool.handler(
    { operation: "create", horizon: "stage", goal: "Stage 2" },
    contextOf("create-1")
  );
  assert.equal(firstCreate.status, "failed");
  assert.match(firstCreate.content, /Stage closed in fast mode/);

  const secondCreate = await tool.handler(
    { operation: "create", horizon: "stage", goal: "Stage 2 retry" },
    contextOf("create-2")
  );
  assert.equal(secondCreate.status, "failed");
  assert.match(secondCreate.content, /Repeated stage creation in the same fast turn is blocked/);
  assert.equal(deferredCount, 2);
});

import assert from "node:assert/strict";
import test from "node:test";

import {
  mergeNoActiveWorkspaceFocus,
  mergeWorkingContextFocus,
  parseAssetCounts,
  parsePosition3D,
  renderWorkingContextOverview,
  renderWorkingContextSplit,
  resolveParentProject,
  workspaceCarriedNeeds,
} from "@ludens/core/context-state/workspace-overview.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContext,
} from "@ludens/core/context-state/workspace-types.ts";

function workspaceOf(
  overrides: Partial<WorkingContext> = {}
): WorkingContext {
  return {
    workspaceId: "ws_1",
    sessionId: "ses_1",
    revision: 3,
    lifecycle: "open",
    summary: "Build a small base",
    findings: [
      {
        id: "wf_1",
        statement: "The area is flat",
        kind: "extracted",
        evidenceRefs: ["world:site"],
        createdAt: 1,
      },
    ],
    constraints: [
      {
        id: "wc_1",
        text: "Stay within 10 blocks",
        evidenceRefs: ["rule:1"],
      },
    ],
    uncertainties: ["Water source unknown"],
    conflicts: [],
    pendingQueries: ["Check the north side"],
    decisionRefs: [],
    evidenceRefs: [],
    artifactRefs: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

test("renders a bounded overview with the workspace revision", () => {
  const text = renderWorkingContextOverview(
    workspaceOf({ taskRef: "task_1" })
  );
  assert.match(text, /Workspace ws_1 \(revision 3, open\)/);
  assert.match(text, /Task: task_1/);
  assert.match(text, /Constraints:\n- Stay within 10 blocks/);
  assert.match(text, /Summary: Build a small base/);
  assert.match(
    text,
    /Findings:\n- \(extracted\) The area is flat \[world:site\]/
  );
  assert.match(
    text,
    /Findings: 1; Uncertainties: 1; Conflicts: 0; Pending queries: 1\./
  );
  assert.match(text, /context__workspace \(operation: read, workspaceId: ws_1\)/);
  assert.equal(
    renderWorkingContextOverview(workspaceOf({ summary: "" })).includes(
      "Summary:"
    ),
    false
  );
});

test("renders conditional constraints in both the project header and the active workspace", () => {
  for (const [fields, expected] of [
    [{}, "Limit transfer"],
    [{ appliesWhen: "quota is low" }, "Limit transfer [when: quota is low]"],
    [{ revisitWhen: "quota resets" }, "Limit transfer [revisit: quota resets]"],
    [{ appliesWhen: "quota is low", revisitWhen: "quota resets" }, "Limit transfer [when: quota is low; revisit: quota resets]"],
  ] as const) {
    const constraints = [{ id: "wc_1", text: "Limit transfer", evidenceRefs: [], ...fields }];
    const overview = renderWorkingContextOverview(workspaceOf({ constraints }), undefined, {
      parentProject: workspaceOf({ workspaceId: "ws_project", horizon: "project", constraints }),
    });
    const lines = overview.split("\n");
    assert.ok(lines.includes(`- Project constraints: ${expected}`), expected);
    assert.equal(lines[lines.indexOf("Constraints:") + 1], `- ${expected}`, expected);
  }
  const constraints = [{
    id: "wc_1", text: "Delay transfer ".repeat(25),
    appliesWhen: "low capacity ".repeat(15), revisitWhen: "capacity increases ".repeat(10), evidenceRefs: [],
  }];
  const overview = renderWorkingContextOverview(workspaceOf({ constraints }), undefined, {
    parentProject: workspaceOf({ workspaceId: "ws_project", horizon: "project", constraints }),
  });
  const lines = overview.split("\n");
  const project = lines.find(line => line.startsWith("- Project constraints: "))?.slice("- Project constraints: ".length);
  const active = lines[lines.indexOf("Constraints:") + 1].slice(2);
  assert.ok(project && project.length <= 100, project);
  assert.ok(active.length <= 140, active);
  for (const text of [project, active]) assert.match(text, /^Delay.*\[when: low.*; revisit: capacity.*\]$/);
  const shortStatement = workspaceOf({ constraints: [{ ...constraints[0], text: "Wait" }] });
  assert.match(renderWorkingContextOverview(shortStatement), /- Wait \[when: low.*; revisit: capacity.*\]/);
});

test("an open stage shows its terminal checklist and observed supply shortfalls before the detail budget", () => {
  const needs = [
    ...Array.from({ length: 8 }, (_, i) => ({ resource: `supply-${i}`, quantity: 1 })),
    { resource: "ration", quantity: 5 },
  ];
  const assetCounts = new Map(needs.slice(0, 8).map((need) => [need.resource.replace("-", "_"), 1]));
  assetCounts.set("ration", 2);
  const facts = { assetCounts, storageAssetCounts: new Map([["ration", 8]]), runsSinceLastProgress: 30 };
  const item = { id: "step", text: "Verify", updatedAt: 1 } as const;
  for (const [label, statuses, terminal] of [
    ["done", ["done"], true], ["all dropped", ["dropped"], true], ["mixed terminal", ["done", "dropped"], true],
    ["empty", [], false], ["still active", ["done", "active"], false], ["blocked", ["done", "blocked"], false],
    ["pending", ["done", "pending"], false],
  ] as const) {
    const stage = workspaceOf({ horizon: "stage", needs, checklist: statuses.map((status, i) => ({ ...item, id: `step${i}`, status })) });
    const overview = renderWorkingContextOverview(stage, { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 600 }, facts);
    assert.equal(overview.includes("[all checklist items completed — close or update this workspace]"), terminal, label);
    if (label === "all dropped") assert.match(overview, /0 done, 1 dropped/, label);
    if (label === "mixed terminal") assert.match(overview, /1 done, 1 dropped/, label);
    assert.match(overview, /carried shortfalls.*ration.*short 3/i, label);
    if (terminal) assert.doesNotMatch(renderWorkingContextOverview(stage, undefined, facts), /Progress fact:/, label);
    assert.doesNotMatch(renderWorkingContextOverview(stage), /carried shortfalls/i, label);
  }
  const noTargets = renderWorkingContextOverview(workspaceOf({ horizon: "stage", needs: [] }));
  assert.match(noTargets, /supply.*needs.*resource.*quantity/i);
  const requested = workspaceOf({ needs: [{ resource: "ration", quantity: 5 }] });
  const reported = { reportedAssetCounts: new Map([["ration", 2]]) };
  for (const [label, facts, detail] of [
    ["reported", reported, "reported vs budget"],
    ["reported and remembered", { ...reported, storageAssetCounts: new Map([["ration", 9]]) }, "reported carried and remembered storage vs budget"],
  ] as const) {
    const overview = renderWorkingContextOverview(requested, undefined, facts);
    assert.match(overview, /Reported carried shortfalls: ration short 3/, label);
    assert.ok(overview.includes(`Declared needs (${detail})`), label);
    assert.doesNotMatch(overview, /Observed carried shortfalls/, label);
  }
  assert.doesNotMatch(renderWorkingContextOverview(requested, undefined, {
    ...reported, assetCounts: new Map([["ration", 5]]),
  }), /shortfalls/i);
  const qualified = new Map([["supply:ration", 5]]);
  assert.doesNotMatch(renderWorkingContextOverview(requested, undefined, { reportedAssetCounts: qualified }), /shortfalls/i);
  assert.match(renderWorkingContextOverview(requested, undefined, {
    reportedAssetCounts: new Map([...qualified, ["other:ration", 7]]),
  }), /carried quantity unknown/i);
  const parts = { reportedAssetCounts: new Map([["lab:part-a", 1], ["lab:part_a", 3]]) };
  const exact = workspaceOf({ needs: [{ resource: "lab:part-a", quantity: 4 }] });
  assert.match(renderWorkingContextOverview(exact, undefined, parts), /Reported carried shortfalls: lab:part-a short 3/);
  const ambiguous = workspaceOf({ needs: [{ resource: "lab:Part A", quantity: 4 }] });
  assert.match(renderWorkingContextOverview(ambiguous, undefined, parts), /carried quantity unknown/i);
});

test("bounds retained findings, summary, checklist evidence, and uncertainties while keeping details readable", () => {
  const text = renderWorkingContextOverview(
    workspaceOf({
      summary: "s".repeat(300),
      checklist: [
        {
          id: "chk_1",
          text: "First milestone",
          status: "done",
          evidence: "e".repeat(120),
          updatedAt: 1,
        },
        {
          id: "chk_2",
          text: "Blocked item",
          status: "blocked",
          note: "n".repeat(120),
          updatedAt: 1,
        },
        { id: "chk_3", text: "f".repeat(240), status: "active", updatedAt: 1 },
      ],
      findings: Array.from({ length: 7 }, (_, index) => ({
        id: `wf_${index}`,
        statement:
          index === 4
            ? "Inferred conclusion"
            : index === 6
              ? "x".repeat(400)
              : `Conclusion ${index}`,
        kind: index === 4 ? ("inferred" as const) : ("extracted" as const),
        evidenceRefs: [`ctx-artifact:${index}`],
        createdAt: 1,
      })),
      pendingQueries: ["q".repeat(200)],
      uncertainties: ["u".repeat(200)],
    })
  );
  assert.match(text, /- \(extracted\) Conclusion 3 \[ctx-artifact:3\]/);
  assert.match(text, /- \(inferred\) Inferred conclusion \[ctx-artifact:4\]/);
  assert.match(text, /x{140}\.\.\./);
  assert.match(text, /- \.\.\. 3 more findings/);
  assert.equal(text.includes("Conclusion 2"), false);
  assert.match(text, /Summary: s{240}\.\.\./);
  assert.match(text, /^Current focus item: \[>\] chk_3: f{140}\.\.\.$/m);
  assert.match(text, /\(evidence: e{80}\.\.\.\)/);
  assert.match(text, /\(n{80}\.\.\.\)/);
  assert.match(text, /- q{140}\.\.\./);
  assert.match(text, /- u{140}\.\.\./);
});

test("shows release-candidate findings before unrelated newest findings", () => {
  const text = renderWorkingContextOverview(
    workspaceOf({
      releaseCandidates: ["ctx-artifact:release"],
      findings: [
        {
          id: "wf_old",
          statement: "Old release conclusion",
          kind: "extracted",
          evidenceRefs: ["ctx-artifact:release"],
          createdAt: 1,
        },
        {
          id: "wf_new",
          statement: "New unrelated conclusion",
          kind: "extracted",
          evidenceRefs: ["ctx-artifact:other"],
          createdAt: 2,
        },
      ],
    })
  );
  assert.ok(
    text.indexOf("Old release conclusion") <
      text.indexOf("New unrelated conclusion")
  );
});

test("calibrates the overview budget for a maximal workspace", () => {
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS };
  const text = renderWorkingContextOverview(
    workspaceOf({
      summary: "s".repeat(limits.maxSummaryChars),
      constraints: Array.from(
        { length: limits.maxConstraints },
        (_, index) => ({
          id: `wc_${index}`,
          text: "c".repeat(limits.maxConstraintChars),
          evidenceRefs: [],
        })
      ),
      findings: Array.from({ length: 6 }, (_, index) => ({
        id: `wf_${index}`,
        statement: "f".repeat(limits.maxStatementChars),
        kind: "extracted" as const,
        evidenceRefs: [],
        createdAt: index,
      })),
    }),
    limits
  );
  assert.ok(text.length <= limits.maxOverviewChars);
  assert.match(text, /overview truncated; read ws_1 for details/);
});

test("truncates the overview with an explicit recoverable marker", () => {
  const limits = {
    ...DEFAULT_WORKING_CONTEXT_LIMITS,
    maxOverviewChars: 120,
  };
  const text = renderWorkingContextOverview(
    workspaceOf({
      constraints: [
        {
          id: "wc_1",
          text: "A very long constraint ".repeat(20),
          evidenceRefs: [],
        },
      ],
    }),
    limits
  );
  assert.ok(text.length <= 120);
  assert.match(text, /overview truncated; read ws_1 for details/);
});

test("keeps the project header and stage plan at the start of a truncated overview", () => {
  const stage = workspaceOf({
    horizon: "stage",
    parentWorkspaceId: "ws_proj",
    goal: "Survey the site",
    milestones: [{ id: "m1", title: "Map the site", status: "active", updatedAt: 1 }],
    checklist: [{ id: "c1", text: "Measure the north edge", status: "pending", updatedAt: 1 }],
  });
  const parentProject = workspaceOf({
    workspaceId: "ws_proj",
    horizon: "project",
    goal: "Map the region",
    constraints: [], findings: [],
    milestones: [{ id: "p1", title: "Catalog sites", status: "pending", updatedAt: 1 }],
  });
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 375 };
  const overview = renderWorkingContextOverview(stage, limits, { parentProject });

  assert.deepEqual(overview.split("\n").slice(0, 8), [
    "Long-horizon project ws_proj (rev 3, open): Map the region (milestones 0/1 done)",
    "- [ ] p1: Catalog sites",
    "Workspace ws_1 (revision 3, open, stage, parent ws_proj)",
    "Goal: Survey the site",
    "Milestones (0/1 done):",
    "- [>] m1: Map the site",
    "Checklist (0/1 done):",
    "- [ ] c1: Measure the north edge",
  ]);
  assert.ok(overview.length <= limits.maxOverviewChars);
  assert.match(overview, /\n\.\.\.\[workspace overview truncated; read ws_1 for details\]$/);
});

test("keeps early operator constraints and recent hazards visible in a bounded project header", () => {
  const constraints = [
    { id: "wc_1", text: "[operator_constraint] Keep survey records" },
    { id: "wc_2", text: "[operator_suggested] Record access conditions" },
    { id: "wc_operator_3", text: "Record equipment limits" },
    { id: "wc_4", text: "Original access report is outdated" },
    { id: "wc_5", text: "The gate is locked" },
    { id: "wc_6", text: "The path washed out" },
    { id: "wc_7", text: "The crossing flooded" },
  ];
  const stage = workspaceOf({ horizon: "stage" });
  for (const [label, input, expected, budget] of [
    ["three constraints", constraints.slice(0, 3),
      "[operator_constraint] Keep survey records; [operator_suggested] Record access conditions; Record equipment limits", 900],
    ["five constraints", constraints.slice(2),
      "Record equipment limits; Original access report is outdated; The gate is locked; The path washed out; The crossing flooded", 1_600],
    ["operator text markers", constraints,
      "[operator_constraint] Keep survey records; [operator_suggested] Record access conditions; The gate is locked; The path washed out; The crossing flooded (+2 more)", 1_600],
    ["operator id marker", constraints.slice(1),
      "[operator_suggested] Record access conditions; Record equipment limits; The gate is locked; The path washed out; The crossing flooded (+1 more)", 1_600],
    ["no operator markers", [
      { id: "wc_0", text: "Opening readings are outdated" },
      { id: "wc_8", text: "The route has low visibility" },
      ...constraints.slice(3),
    ], "The route has low visibility; Original access report is outdated; The gate is locked; The path washed out; The crossing flooded (+1 more)", 1_600],
  ] as const) {
    const parentProject = workspaceOf({
      workspaceId: "ws_project",
      horizon: "project",
      goal: "Map the region",
      constraints: input.map(constraint => ({ ...constraint, evidenceRefs: [] })),
      anchors: Array.from({ length: input.length > 3 ? 4 : 1 }, (_, index) => ({
        id: `anc_${index}`, label: "Survey marker ".repeat(5),
        location: "A long description of the survey marker location. ".repeat(2),
        note: "The marker was logged during the initial site survey.", createdAt: 1,
      })),
      milestones: Array.from({ length: 6 }, (_, index) => ({
        id: `ms_${index}`, title: "Record evidence of access conditions. ".repeat(2), status: "pending", updatedAt: 1,
      })),
      findings: [],
    });
    const overview = renderWorkingContextOverview(stage, undefined, { parentProject });
    const headerLength = overview.indexOf("\nWorkspace ws_1 ");
    assert.ok(headerLength > 0 && headerLength <= budget, `${label}: ${headerLength} characters`);
    const headerLines = overview.slice(0, headerLength).split("\n");
    const anchorsIndex = headerLines.findIndex(line => line.startsWith("- Project anchors:"));
    assert.notEqual(anchorsIndex, -1, label);
    assert.equal(headerLines[anchorsIndex + 1], `- Project constraints: ${expected}`, label);
  }
});

test("bounds the combined project goal and milestones so the stage checklist still fits", () => {
  const parentProject = workspaceOf({
    workspaceId: "ws_proj",
    horizon: "project",
    goal: "Map the region. ".repeat(8),
    milestones: Array.from({ length: 5 }, (_, i) => ({
      id: `ms_${i + 1}`, title: "Catalog the landmarks. ".repeat(3), status: "pending", updatedAt: 1,
    })),
  });
  const stage = workspaceOf({
    horizon: "stage",
    parentWorkspaceId: "ws_proj",
    goal: "Survey the site",
    checklist: [{ id: "c1", text: "Measure the north edge", status: "pending", updatedAt: 1 }],
  });
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 625 };
  const overview = renderWorkingContextOverview(stage, limits, { parentProject });
  const headerChars = overview.indexOf("\nWorkspace ws_1 ");

  assert.ok(headerChars > 0 && headerChars <= 420, `project header used ${headerChars} characters`);
  assert.match(overview, /Goal: Survey the site\nChecklist \(0\/1 done\):\n- \[ \] c1: Measure the north edge/);
  assert.match(overview, /workspace overview truncated; read ws_1 for details/);
});

test("merges only the selected workspace into the focus", () => {
  const base = {
    goal: { id: "goal_1", description: "Survive" },
    stateSummary: "Caller summary",
    activeTaskIds: ["task_1", "task_2"],
  };
  const merged = mergeWorkingContextFocus(
    base,
    workspaceOf({ taskRef: "task_1" })
  );
  assert.equal(merged.goal?.id, "goal_1");
  assert.ok(merged.stateSummary?.startsWith("Caller summary\n\nWorkspace ws_1"));
  assert.deepEqual(merged.activeTaskIds, ["task_1", "task_2"]);
  assert.equal(merged.stateSummary?.includes("ws_2"), false);

  const noBase = mergeWorkingContextFocus(
    {},
    workspaceOf()
  );
  assert.equal("activeTaskIds" in noBase, false);
  assert.match(noBase.stateSummary ?? "", /Workspace ws_1/);
});

test("parsePosition3D extracts finite 3D coordinates and rejects non-coordinates", () => {
  const cases: readonly {
    readonly label: string;
    readonly input: string;
    readonly expected: readonly [number, number, number] | undefined;
  }[] = [
    {
      label: "json object",
      input: '{"x":-539.5,"y":67,"z":133.25}',
      expected: [-539.5, 67, 133.25],
    },
    {
      label: "parenthesized tuple with trailing label",
      input: "(-545, -48, 140) deepslate frontier",
      expected: [-545, -48, 140],
    },
    {
      label: "labeled coordinates",
      input: "x=12.5, y=-32, z=90",
      expected: [12.5, -32, 90],
    },
    {
      label: "non-coordinate landmark",
      input: "north harbor",
      expected: undefined,
    },
    {
      label: "empty string",
      input: "   ",
      expected: undefined,
    },
  ];
  for (const row of cases) {
    assert.deepEqual(parsePosition3D(row.input), row.expected, row.label);
  }
});

test("parseAssetCounts sums stacks, handles empty/json, and stays undefined on opaque text", () => {
  const multiStack = parseAssetCounts(
    "iron_pickaxe x1 (240/250) [s36], torch x12 [s37], cobblestone x64 [s38], cobblestone x18 [s39] (32 empty, e.g. s9,s10)"
  );
  assert.ok(multiStack !== undefined);
  assert.equal(multiStack.get("iron_pickaxe"), 1);
  assert.equal(multiStack.get("torch"), 12);
  assert.equal(multiStack.get("cobblestone"), 82);

  const fullSummary = parseAssetCounts(
    "coal x7 [s9], torch x2 [s10] (0 empty — INVENTORY FULL (slots 9..44))"
  );
  assert.ok(fullSummary !== undefined);
  assert.equal(fullSummary.get("coal"), 7);
  assert.equal(fullSummary.get("torch"), 2);

  const emptySummary = parseAssetCounts("empty (36 empty, e.g. s9,s10)");
  assert.ok(emptySummary !== undefined);
  assert.equal(emptySummary.size, 0);

  const jsonArray = parseAssetCounts(
    '[{"name":"Wood Plank","count":8},{"resource":"wood-plank","quantity":4}]'
  );
  assert.ok(jsonArray !== undefined);
  assert.equal(jsonArray.get("wood_plank"), 12);

  const jsonMap = parseAssetCounts('{"rope":3,"ration":5}');
  assert.ok(jsonMap !== undefined);
  assert.equal(jsonMap.get("rope"), 3);
  assert.equal(jsonMap.get("ration"), 5);

  const containers = parseAssetCounts([
    { item: "Wire Coil", amount: 3 },
    { id: "wire-coil", quantity: 1 },
    { id: "invalid", amount: -1 },
  ]);
  assert.deepEqual([...containers ?? []], [["wire_coil", 4]]);
  assert.deepEqual([...parseAssetCounts({ gear: 7 }) ?? []], [["gear", 7]]);

  assert.equal(parseAssetCounts("unavailable"), undefined);
  assert.equal(parseAssetCounts(""), undefined);

  assert.deepEqual(
    parsePosition3D("{not-json} x=4, y=65, z=-12"),
    [4, 65, -12]
  );
  const idArray = parseAssetCounts(
    '[null,{"id":"wheat_seed","count":6},{"id":"   ","count":2},{"id":"bad","count":-1}]'
  );
  assert.equal(idArray?.get("wheat_seed"), 6);
  const fallbackText = parseAssetCounts("{not-json}, oak_sapling x5, +3 more");
  assert.equal(fallbackText?.get("oak_sapling"), 5);
  const singularSReconciled = mergeWorkingContextFocus(
    {},
    workspaceOf({ needs: [{ resource: "wheat_seeds", quantity: 6 }] }),
    DEFAULT_WORKING_CONTEXT_LIMITS,
    { assetCounts: idArray }
  );
  assert.match(singularSReconciled.stateSummary ?? "", /wheat_seeds 6\/6 \[met\]/);
});

test("resolveParentProject returns undefined when no open project or linked parent exists and covers project header branches", async () => {
  const emptyStore = {
    async list() {
      return [];
    },
    async get() {
      return null;
    },
  } as unknown as Parameters<typeof resolveParentProject>[0];
  assert.equal(
    await resolveParentProject(emptyStore, "ses_1", workspaceOf({ horizon: "stage" })),
    undefined
  );
  assert.equal(
    await resolveParentProject(
      emptyStore,
      "ses_1",
      workspaceOf({ horizon: "stage", parentWorkspaceId: "ws_missing" })
    ),
    undefined
  );
  const finishedParent = workspaceOf({
    horizon: "stage", checklist: [{ id: "chk_1", text: "Inspect", status: "done", updatedAt: 1 }],
  });
  const linkedStore = { ...emptyStore, async get() { return finishedParent; } };
  assert.equal(await resolveParentProject(linkedStore, "ses_1",
    workspaceOf({ workspaceId: "ws_child", horizon: "stage", parentWorkspaceId: finishedParent.workspaceId })), undefined);
  const withBgProject = mergeWorkingContextFocus(
    {},
    workspaceOf({ horizon: "stage", resumeWorkspaceId: "ws_prev" }),
    DEFAULT_WORKING_CONTEXT_LIMITS,
    {
      parentProject: workspaceOf({
        workspaceId: "ws_proj",
        horizon: "project",
        goal: "Establish farm",
        milestones: Array.from({ length: 7 }, (_, i) => ({
          id: `m_${i + 1}`,
          title: `M${i + 1}`,
          status: i === 0 ? ("done" as const) : ("pending" as const),
          updatedAt: 1,
        })),
      }),
    }
  );
  assert.match(withBgProject.stateBody ?? "", /Long-horizon project \(background\) ws_proj.*Establish farm \(milestones 1\/7 done\)/);
  assert.match(withBgProject.stateBody!, /\[x\] m_1: M1.*\[ \] m_6: M6 \(\+1 more\)/);
  const withLinkedProject = mergeWorkingContextFocus(
    {},
    workspaceOf({ horizon: "stage", parentWorkspaceId: "ws_proj" }),
    DEFAULT_WORKING_CONTEXT_LIMITS,
    {
      parentProject: workspaceOf({
        workspaceId: "ws_proj",
        horizon: "project",
        goal: "Establish farm",
        milestones: Array.from({ length: 7 }, (_, i) => ({
          id: `m_${i + 1}`,
          title: `M${i + 1}`,
          status: "pending" as const,
          updatedAt: 1,
        })),
      }),
    }
  );
  assert.match(withLinkedProject.stateBody ?? "", /Long-horizon project ws_proj.*Establish farm.*\(\+1 more\)/s);
});

test("reconciles declared needs and annotates anchor distances when runtime facts are provided", () => {
  const ws = workspaceOf({
    anchors: [
      {
        id: "anc_1",
        label: "mine_mouth",
        location: "(-539, 67, 133)",
        note: "surface entrance",
        createdAt: 1,
      },
      {
        id: "anc_2",
        label: "deep_frontier",
        location: "(-539, 49, 133)",
        note: "tunnel bottom",
        createdAt: 2,
      },
      {
        id: "anc_3",
        label: "landmark",
        location: "north harbor",
        createdAt: 3,
      },
    ],
    needs: [
      { resource: "iron_pickaxe", quantity: 1, note: "deep ore" },
      { resource: "torches", quantity: 16 },
      { resource: "ration", quantity: 5 },
    ],
  });

  // Without runtime facts: honest budget-only fallback, no fabricated counts or distances.
  const withoutFacts = renderWorkingContextOverview(ws);
  assert.match(
    withoutFacts,
    /Declared needs \(budget only, not owned\): iron_pickaxe x1 \(deep ore\), torches x16, ration x5/
  );
  assert.equal(withoutFacts.includes("[~"), false);

  // With runtime facts: read-only arithmetic for met/short status and anchor distance/dy.
  const merged = mergeWorkingContextFocus(
    {},
    ws,
    DEFAULT_WORKING_CONTEXT_LIMITS,
    {
      currentPosition: [-537, 67, 133],
      assetCounts: new Map([
        ["iron_pickaxe", 1],
        ["torch", 4],
      ]),
    }
  );
  const text = merged.stateSummary ?? "";
  assert.match(
    text,
    /- anc_1 \[mine_mouth\]: \(-539, 67, 133\) \[~2m, dy=0\] — surface entrance/
  );
  assert.match(
    text,
    /- anc_2 \[deep_frontier\]: \(-539, 49, 133\) \[~18m, dy=-18\] — tunnel bottom/
  );
  assert.match(text, /- anc_3 \[landmark\]: north harbor$/m);
  assert.match(
    text,
    /Declared needs \(observed vs budget\): iron_pickaxe 1\/1 \[met\] \(deep ore\), torches 4\/16 \[short 12\], ration 0\/5 \[short 5\]/
  );
});

test("reconciles need budgets with carried and remembered quantities by provenance", () => {
  const ws = workspaceOf({
    needs: [
      { resource: "parts", quantity: 5, note: "reserve" },
      { resource: "spool", quantity: 3 },
    ],
  });
  const cases = [
    {
      label: "remembered alone leaves carried unknown",
      facts: { storageAssetCounts: new Map([["part", 7]]) },
      expected: "parts 7 remembered (unverified) / 5 (reserve), spool 0 remembered (unverified) / 3",
    },
    {
      label: "storage covers the remainder but does not establish possession",
      facts: { assetCounts: new Map([["part", 2]]), storageAssetCounts: new Map([["part", 3]]) },
      expected: "parts 2 carried + 3 remembered (unverified) / 5 [covered with remembered] (reserve), spool 0/3 [short 3]",
    },
    {
      label: "carried alone meets the budget and remembered storage leaves a residual shortfall",
      facts: {
        assetCounts: new Map([["part", 5], ["spool", 1]]),
        storageAssetCounts: new Map([["part", 8], ["spool", 1]]),
      },
      expected: "parts 5 carried + 8 remembered (unverified) / 5 [met carried] (reserve), spool 1 carried + 1 remembered (unverified) / 3 [short 1]",
    },
  ];
  for (const { label, facts, expected } of cases) {
    const line = renderWorkingContextOverview(ws, undefined, facts)
      .split("\n").find((entry) => entry.startsWith("Declared needs"));
    assert.ok(line?.endsWith(expected), `${label}: ${line}`);
  }
});

test("declared needs credit confirmed placements alongside carried inventory", () => {
  const workspace = workspaceOf({ needs: [{ resource: "obsidian", quantity: 10 }] });
  const carried = { assetCounts: new Map([["obsidian", 7]]) };
  const reported = { reportedAssetCounts: carried.assetCounts };
  const placed = (quantity: number) => new Map([["material:obsidian", quantity]]);
  const remembered = { storageAssetCounts: new Map([["obsidian", 1]]) };
  const legacy = "Declared needs (observed vs budget): obsidian 7/10 [short 3]";
  const legacyNote = "Observed carried shortfalls: obsidian short 3.";
  for (const [label, facts, expectedLine, shortfall] of [
    ["omitted placement", carried, legacy, legacyNote],
    ["zero placement", { ...carried, placedAssetCounts: placed(0) }, legacy, legacyNote],
    ["ambiguous material", { ...carried, placedAssetCounts: new Map([...placed(4), ["other:obsidian", 8]]) }, legacy, legacyNote],
    ["exact target", { ...carried, placedAssetCounts: placed(3) },
      "obsidian 7 carried + 3 placed / 10 [met]", undefined],
    ["above target", { ...carried, placedAssetCounts: placed(4) },
      "obsidian 7 carried + 4 placed / 10 [met]", undefined],
    ["one still needed", { ...reported, placedAssetCounts: placed(2) },
      "obsidian 7 carried + 2 placed / 10 [short 1]", "Reported carried shortfalls: obsidian short 1 (after 2 placed)."],
    ["remembered storage covers the balance", { ...carried, ...remembered, placedAssetCounts: placed(2) },
      "obsidian 7 carried + 2 placed + 1 remembered (unverified) / 10 [met]", "Observed carried shortfalls: obsidian short 1 (after 2 placed)."],
    ["unknown carried amount", { placedAssetCounts: placed(4) },
      "obsidian unknown carried + 4 placed / 10 [unknown]", undefined],
  ] as const) {
    const overview = renderWorkingContextOverview(workspace, undefined, facts).split("\n");
    const line = overview.find((entry) => entry.startsWith("Declared needs"));
    assert.ok(line?.endsWith(expectedLine), `${label}: ${line}`);
    assert.equal(workspaceCarriedNeeds(workspace, facts)?.shortfallNote, shortfall, label);
    assert.equal(overview.find((entry) => entry.includes("carried shortfalls:")), shortfall, label);
  }
});

test("shows stage duration at one online minute or two tool-active runs for the selected workspace", () => {
  const cases = [
    ["under both thresholds", { stageOnlineMs: 59_999, stageRuns: 1 }, undefined],
    ["two runs, sub-minute visit", { stageOnlineMs: 59_999, stageRuns: 2 }, "2 runs with tool activity"],
    ["only runs supplied", { stageRuns: 3 }, "3 runs with tool activity"],
    ["only time supplied", { stageOnlineMs: 60_000 }, "~1m online"],
    ["timed visit with zero runs omits 0-run phrase", { stageOnlineMs: 60_000, stageRuns: 0 }, "~1m online"],
    ["a timed visit with one run", { stageOnlineMs: 121_000, stageRuns: 1 }, "~2m online across 1 run with tool activity"],
    ["activity belongs to the previous workspace", { stageWorkspaceId: "ws_previous", stageOnlineMs: 121_000, stageRuns: 3 }, undefined],
  ] as const;
  for (const [label, facts, expected] of cases) {
    const line = renderWorkingContextOverview(workspaceOf(), undefined, facts)
      .split("\n").find((entry) => entry.startsWith("Stage duration fact:"));
    assert.equal(line, expected && `Stage duration fact: ${expected} in this workspace.`, label);
  }
  const switched = renderWorkingContextOverview(workspaceOf({
    checklist: [{ id: "step", text: "Measure", status: "pending", updatedAt: 1 }],
    detour: { reason: "survey", startedAt: 1 },
  }), undefined, {
    stageWorkspaceId: "ws_previous", stageRuns: 2, activeStageRuns: 2,
    runsSinceLastProgress: 30, detourOnlineMs: 600_000,
  });
  assert.doesNotMatch(switched, /Stage duration fact:|Commitment fact:|Progress fact:|Detour age fact:/);
});

test("reports early stage commitment when a pending or focused step remains and none are done", () => {
  for (const [label, statuses, reportsCommitment] of [
    ["only focused", ["active"], true],
    ["only pending", ["pending"], true],
    ["only blocked", ["blocked"], false],
    ["already completed a step", ["active", "done"], false],
    ["only dropped", ["dropped"], false],
    ["no checklist", undefined, false],
  ] as const) {
    const workspace = workspaceOf({
      horizon: "stage",
      checklist: statuses?.map((status, i) => ({
        id: `chk_${i + 1}`, text: "Measure", status, updatedAt: 1,
      })),
    });
    const overview = renderWorkingContextOverview(workspace, undefined, { activeStageRuns: 1 });
    assert.equal(
      overview.includes("Commitment fact: active stage has run 1 run(s) with 0 completed steps."),
      reportsCommitment,
      label
    );
  }
});

test("reports planning scope for open workspaces with multiple milestones and three unfinished steps", () => {
  const twoOpenMilestones = [
    { id: "ms_1", title: "Phase 1", status: "pending" as const, updatedAt: 1 },
    { id: "ms_2", title: "Phase 2", status: "active" as const, updatedAt: 2 },
  ];
  const threeUnfinishedChecklist = [
    { id: "chk_1", text: "Step A", status: "pending" as const, updatedAt: 1 },
    { id: "chk_2", text: "Step B", status: "blocked" as const, updatedAt: 2 },
    { id: "chk_3", text: "Step C", status: "pending" as const, updatedAt: 3 },
  ];

  const cases = [
    [
      "multi-milestone project with 3 unfinished checklist items emits fact",
      workspaceOf({
        workspaceId: "ws_proj_big",
        horizon: "project",
        milestones: twoOpenMilestones,
        checklist: threeUnfinishedChecklist,
      }),
      "project",
    ],
    [
      "done and dropped checklist items still permit the project stage scope fact",
      workspaceOf({
        workspaceId: "ws_proj_done",
        horizon: "project",
        milestones: twoOpenMilestones,
        checklist: [
          { id: "chk_1", text: "Step A", status: "done" as const, updatedAt: 1 },
          { id: "chk_2", text: "Step B", status: "pending" as const, updatedAt: 2 },
          { id: "chk_3", text: "Step C", status: "pending" as const, updatedAt: 3 },
          { id: "chk_4", text: "Step D", status: "dropped" as const, updatedAt: 4 },
        ],
      }),
      "project",
    ],
    [
      "project with only 2 unfinished checklist items emits the stage scope fact",
      workspaceOf({
        workspaceId: "ws_proj_small",
        horizon: "project",
        milestones: twoOpenMilestones,
        checklist: threeUnfinishedChecklist.slice(0, 2),
      }),
      "project",
    ],
    [
      "project with only 1 open milestone (other done/dropped) emits the stage scope fact",
      workspaceOf({
        workspaceId: "ws_proj_one_ms",
        horizon: "project",
        milestones: [
          { id: "ms_1", title: "Phase 1", status: "done" as const, updatedAt: 1 },
          { id: "ms_2", title: "Phase 2", status: "pending" as const, updatedAt: 2 },
          { id: "ms_3", title: "Phase 3", status: "dropped" as const, updatedAt: 3 },
        ],
        checklist: threeUnfinishedChecklist,
      }),
      "project",
    ],
    [
      "an open stage describes its actual scope",
      workspaceOf({
        workspaceId: "ws_stage_1",
        horizon: "stage",
        milestones: twoOpenMilestones,
        checklist: threeUnfinishedChecklist,
      }),
      "stage",
    ],
    [
      "a legacy workspace describes its unspecified horizon",
      workspaceOf({
        workspaceId: "ws_unscoped",
        milestones: twoOpenMilestones,
        checklist: threeUnfinishedChecklist,
      }),
      "unspecified",
    ],
    ...(["suspended", "closed"] as const).map((lifecycle) => [
      `${lifecycle} project is not active`,
      workspaceOf({ lifecycle, horizon: "project", milestones: twoOpenMilestones, checklist: threeUnfinishedChecklist }),
      false,
    ] as const),
  ] as const;

  for (const [label, ws, expectedHorizon] of cases) {
    const overview = renderWorkingContextOverview(ws);
    if (expectedHorizon === "project") {
      assert.match(overview, /Stage scope fact:.*long-horizon project/, label);
      assert.ok(overview.includes(`parentWorkspaceId:"${ws.workspaceId}"`), label);
      assert.doesNotMatch(overview, /with no focused stage child/, label);
    } else if (expectedHorizon !== false) {
      const line = overview.split("\n").find((entry) => entry.startsWith("Planning scope fact:"));
      assert.ok(line, label);
      assert.ok(line.includes(`horizon:"${expectedHorizon}"`), label);
      assert.match(line, /2 open milestones and 3 unfinished checklist items/, label);
      assert.match(line, /horizon:"project".*horizon:"stage".*needs.*anchors/, label);
    } else {
      assert.doesNotMatch(overview, /(?:Planning|Stage) scope fact:/, label);
    }
  }
  const crowded = workspaceOf({
    milestones: twoOpenMilestones,
    checklist: Array.from({ length: 10 }, (_, i) => ({
      id: `step-${i}`, text: "Measure the reference point. ".repeat(16), status: "pending", updatedAt: 1,
    })),
  });
  assert.match(renderWorkingContextOverview(crowded), /Planning scope fact:.*2 open milestones and 10 unfinished checklist items/);
});

test("shows the checklist focus, pending items, and recent blockers in order and counts omissions by status", () => {
  const blocked = Array.from({ length: 10 }, (_, i) => ({
    id: `b${i + 1}`, text: "Await evidence", status: "blocked" as const, updatedAt: i === 0 ? 20 : i,
  }));
  const pending = Array.from({ length: 12 }, (_, i) => ({
    id: `p${i + 1}`, text: "Measure", status: "pending" as const, updatedAt: 1,
  }));
  const firstTen = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10"];
  const focus = { id: "focus", text: "Verify the reading", status: "active" as const, updatedAt: 1 };
  const cases = [
    {
      label: "the selected item precedes pending work and the two most recent blockers",
      checklist: [...blocked.slice(0, 3), ...pending.slice(0, 2), focus],
      header: "Checklist (0/6 done):",
      visible: ["focus", "p1", "p2", "b3", "b1"],
      omissions: ["- [!] ... 1 earlier blocked checklist item"],
    },
    {
      label: "a late focus stays visible even with a full window of pending work",
      checklist: [...pending, focus],
      header: "Checklist (0/13 done):",
      visible: ["focus", ...firstTen.slice(0, 9)],
      omissions: ["- ... 3 more checklist items"],
    },
    {
      label: "ten blockers ahead of pending work still leave room for completed evidence",
      checklist: [
        { id: "d1", text: "Measured", status: "done" as const, evidence: "reading", updatedAt: 1 },
        ...blocked, ...pending.slice(0, 2),
        { id: "removed", text: "Retired", status: "dropped" as const, updatedAt: 1 },
      ],
      header: "Checklist (1/13 done):",
      visible: ["p1", "p2", "b10", "b1", "d1"],
      omissions: ["- [!] ... 8 earlier blocked checklist items"],
    },
    {
      label: "one slot after pending work goes to the most recently updated blocker",
      checklist: [...blocked.slice(0, 2), ...pending.slice(0, 9)],
      header: "Checklist (0/11 done):",
      visible: [...firstTen.slice(0, 9), "b1"],
      omissions: ["- [!] ... 1 earlier blocked checklist item"],
    },
    {
      label: "a full pending window reports overflow separately from blocked items",
      checklist: [...blocked.slice(0, 3), ...pending],
      header: "Checklist (0/15 done):",
      visible: firstTen,
      omissions: ["- ... 2 more checklist items", "- [!] ... 3 earlier blocked checklist items"],
    },
    {
      label: "three equally recent blockers keep the last two even below the display cap",
      checklist: blocked.slice(0, 3).map((item) => ({ ...item, updatedAt: 1 })),
      header: "Checklist (0/3 done):",
      visible: ["b2", "b3"],
      omissions: ["- [!] ... 1 earlier blocked checklist item"],
    },
  ];
  for (const { label, checklist, header, visible, omissions } of cases) {
    const before = structuredClone(checklist);
    const lines = renderWorkingContextOverview(workspaceOf({ checklist })).split("\n");
    assert.ok(lines.includes(header), label);
    if (visible[0] === "focus") {
      const headerIndex = lines.indexOf(header);
      assert.equal(lines[headerIndex - 1], "Current focus item: [>] focus: Verify the reading", label);
      assert.equal(lines[headerIndex + 1], "- [>] focus: Verify the reading", label);
    } else {
      assert.ok(!lines.some((line) => line.startsWith("Current focus item:")), label);
    }
    const visibleIds = lines.flatMap((line) => /^- \[[ >!x]\] (\w+): /.exec(line)?.[1] ?? []);
    assert.deepEqual(visibleIds, visible, label);
    assert.deepEqual(lines.filter((line) => line.includes("...")), omissions, label);
    assert.deepEqual(checklist, before, label);
  }
});

test("prioritizes unfinished checklist items and milestones over earlier completed ones when exceeding display caps", () => {
  const checklistCases: readonly {
    readonly label: string;
    readonly checklist: NonNullable<WorkingContext["checklist"]>;
    readonly milestones?: NonNullable<WorkingContext["milestones"]>;
    readonly expectedPresent: readonly RegExp[];
    readonly expectedAbsent: readonly RegExp[];
  }[] = [
    {
      label: "10 done + 5 unfinished checklist items surfaces all 5 unfinished and summarizes 5 earlier completed",
      checklist: [
        ...Array.from({ length: 10 }, (_, i) => ({
          id: `chk_${i + 1}`,
          text: `Completed step ${i + 1}`,
          status: "done" as const,
          updatedAt: i + 1,
        })),
        { id: "chk_11", text: "Find sheep and cows", status: "pending" as const, updatedAt: 11 },
        { id: "chk_12", text: "Plant wheat near water", status: "blocked" as const, note: "need hoe", updatedAt: 12 },
        { id: "chk_13", text: "Fence animal pen", status: "pending" as const, updatedAt: 13 },
        { id: "chk_14", text: "Light farm perimeter", status: "pending" as const, updatedAt: 14 },
        { id: "chk_15", text: "Harvest first crop", status: "pending" as const, updatedAt: 15 },
      ],
      expectedPresent: [
        /Checklist \(10\/15 done\):/,
        /- \[x\] \.\.\. 5 earlier completed checklist items/,
        /- \[x\] chk_6: Completed step 6/,
        /- \[x\] chk_10: Completed step 10/,
        /- \[ \] chk_11: Find sheep and cows/,
        /- \[!\] chk_12: Plant wheat near water \(need hoe\)/,
        /- \[ \] chk_15: Harvest first crop/,
      ],
      expectedAbsent: [
        /chk_1: Completed step 1/,
        /chk_5: Completed step 5/,
        /more checklist items/,
      ],
    },
    {
      label: "1 done + 10 unfinished uses singular earlier-completed summary",
      checklist: [
        { id: "chk_1", text: "Done first", status: "done" as const, updatedAt: 1 },
        ...Array.from({ length: 10 }, (_, i) => ({
          id: `chk_${i + 2}`,
          text: `Open step ${i + 2}`,
          status: "pending" as const,
          updatedAt: i + 2,
        })),
      ],
      expectedPresent: [
        /- \[x\] \.\.\. 1 earlier completed checklist item$/m,
        /- \[ \] chk_2: Open step 2/,
        /- \[ \] chk_11: Open step 11/,
      ],
      expectedAbsent: [/chk_1: Done first/, /more checklist items/],
    },
    {
      label: "3 done + 12 unfinished shows first 10 unfinished plus trailing unfinished overflow count",
      checklist: [
        ...Array.from({ length: 3 }, (_, i) => ({
          id: `chk_${i + 1}`,
          text: `Done ${i + 1}`,
          status: "done" as const,
          updatedAt: i + 1,
        })),
        ...Array.from({ length: 12 }, (_, i) => ({
          id: `chk_${i + 4}`,
          text: `Pending ${i + 4}`,
          status: "pending" as const,
          updatedAt: i + 4,
        })),
      ],
      expectedPresent: [
        /- \[x\] \.\.\. 3 earlier completed checklist items/,
        /- \[ \] chk_4: Pending 4/,
        /- \[ \] chk_13: Pending 13/,
        /- \.\.\. 2 more checklist items/,
      ],
      expectedAbsent: [/chk_1: Done 1/, /chk_14: Pending 14/],
    },
    {
      label: "milestones >8 prioritize active and pending milestones over earlier done ones",
      checklist: [],
      milestones: [
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `ms_${i + 1}`,
          title: `Finished milestone ${i + 1}`,
          status: "done" as const,
          updatedAt: i + 1,
        })),
        { id: "ms_9", title: "Build surface farm", status: "active" as const, updatedAt: 9 },
        { id: "ms_10", title: "Breed livestock", status: "deferred" as const, updatedAt: 10 },
      ],
      expectedPresent: [
        /Milestones \(8\/10 done\):/,
        /- \[x\] \.\.\. 2 earlier completed milestones/,
        /- \[x\] ms_3: Finished milestone 3/,
        /- \[>\] ms_9: Build surface farm/,
        /- \[~\] ms_10: Breed livestock/,
      ],
      expectedAbsent: [/ms_1: Finished milestone 1/, /ms_2: Finished milestone 2/, /more milestones/],
    },
    {
      label: "1 done + 8 pending milestones uses singular earlier-completed milestone line and trailing overflow when >8 unfinished",
      checklist: [],
      milestones: [
        { id: "ms_1", title: "Bootstrapped", status: "done" as const, updatedAt: 1 },
        ...Array.from({ length: 9 }, (_, i) => ({
          id: `ms_${i + 2}`,
          title: `Open milestone ${i + 2}`,
          status: "pending" as const,
          updatedAt: i + 2,
        })),
      ],
      expectedPresent: [
        /- \[x\] \.\.\. 1 earlier completed milestone$/m,
        /- \[ \] ms_2: Open milestone 2/,
        /- \[ \] ms_9: Open milestone 9/,
        /- \.\.\. 1 more milestones/,
      ],
      expectedAbsent: [/ms_1: Bootstrapped/, /ms_10: Open milestone 10/],
    },
  ];

  for (const row of checklistCases) {
    const rendered = renderWorkingContextOverview(
      workspaceOf({
        checklist: row.checklist,
        ...(row.milestones === undefined ? {} : { milestones: row.milestones }),
      })
    );
    for (const pattern of row.expectedPresent) {
      assert.match(rendered, pattern, `${row.label} (missing ${pattern})`);
    }
    for (const pattern of row.expectedAbsent) {
      assert.doesNotMatch(rendered, pattern, `${row.label} (unexpected ${pattern})`);
    }
  }
});

test("stage overview shows the milestone, affect and up to six ordered agenda entries", () => {
  const workspace = workspaceOf({ horizon: "stage", parentMilestoneId: "ms_4" });
  const openAgendas = Array.from({ length: 7 }, (_, i) => ({
    id: "ag_" + (i + 1), kind: "idea" as const, status: "open" as const, attempts: 0,
    text: i === 6 ? "x".repeat(180) : "Later", horizon: i === 6 ? "soon" as const : "later" as const,
    ...(i === 6 ? { note: "remember" } : {}),
  }));
  const facts = { openAgendas, maxOpenAgendas: 9, affectSummary: "curious" };
  for (const [label, statuses, runs, compact, progress] of [
    ["working below threshold", ["active", "blocked"], 29, true, undefined],
    ["stalled at threshold", ["active"], 30, false,
      "Progress fact: 30 run(s) (~2m online) since last checklist/milestone completion."],
    ["stalled above threshold with a blocker", ["pending", "blocked"], 31, false,
      "Progress fact: 31 run(s) (~2m online) since last checklist/milestone completion, 1 blocked."],
    ["all blocked below threshold", ["blocked"], 0, false, undefined],
    ["complete below threshold", ["done"], 1, false, undefined],
    ["complete at threshold", ["done"], 30, false, undefined],
  ] as const) {
    const stage = {
      ...workspace,
      lastProgressAt: 60_000,
      checklist: statuses.map((status, i) => ({ id: `step_${i}`, text: "Survey", status, updatedAt: 1 })),
    };
    const overview = renderWorkingContextOverview(stage, undefined, {
      ...facts, runsSinceLastProgress: runs, onlineNowMs: 180_000,
    });
    const lines = overview.split("\n");
    assert.equal(lines.find((line) => line.startsWith("Next-stage agenda")), compact
      ? "Next-stage agenda: 7/9 open (query context__agenda when choosing the next stage)."
      : "Next-stage agenda (open 7/9):", label);
    assert.equal(lines.filter((line) => line.startsWith("- ag_")).length, compact ? 0 : 6, label);
    assert.equal(lines.find((line) => line.startsWith("Progress fact:")), progress, label);
  }
  assert.match(renderWorkingContextOverview({ ...workspace, horizon: "project" }, undefined, facts),
    /Next-stage agenda \(open 7\/9\):\n- ag_7 /);
  const overview = renderWorkingContextOverview({ ...workspace, lifecycle: "suspended" }, undefined, facts);
  assert.match(overview, /Status fact: this workspace is suspended; resume with context__workspace/);
  assert.match(overview, /Workspace [^\n]*milestone ms_4/);
  assert.match(overview, /^Affect: curious$/m);
  assert.match(overview, /Next-stage agenda \(open 7\/9\):\n- ag_7 \[idea, soon\]: x{100}\.\.\. \(note: remember\)\n- ag_1 /);
  assert.doesNotMatch(overview, /ag_6 /);
  assert.equal(overview.split("\n").filter(line => line.startsWith("- ag_")).length, 6);
  assert.doesNotMatch(renderWorkingContextOverview(workspace, undefined, { affectSummary: "  " }), /Affect:|Next-stage agenda/);
  const emptyAgendaOverview = renderWorkingContextOverview(workspace, undefined, { openAgendas: [], affectSummary: "  " });
  assert.doesNotMatch(emptyAgendaOverview, /Affect:/);
  assert.match(emptyAgendaOverview, /Next-stage agenda: 0\/12 open \(use context__agenda to record future goals, ideas, or questions\)\./);
});

test("split workspace retains completed evidence and keeps current work in focus", () => {
  const workspace = workspaceOf({
    goal: "Verify the crossing\nCurrent method: historical note",
    currentMethod: "Measure the span",
    milestones: [
      { id: "mapped", title: "Map the banks", status: "done", evidence: "Survey complete", updatedAt: 1 },
      { id: "cross", title: "Inspect route", status: "active", updatedAt: 1 },
    ],
    checklist: [
      { id: "width", text: "Record width", status: "done", evidence: "12 metres", updatedAt: 1 },
      { id: "depth", text: "Record depth", status: "blocked", note: "reading unavailable", updatedAt: 1 },
    ],
  });
  const { body, activeFocus } = renderWorkingContextSplit(workspace);
  assert.ok(body);
  for (const fact of ["Summary: Build a small base",
    "Stay within 10 blocks", "world:site", "Check the north side", "Water source unknown",
    "Milestones (1/2 done):", "Checklist (1/2 done):", "Map the banks", "Survey complete", "Record width", "12 metres", "operation: read"]) {
    assert.ok(body.includes(fact), fact);
    assert.ok(!activeFocus.includes(fact), fact);
  }
  for (const fact of ["Goal: Verify the crossing\nCurrent method: historical note", "revision 3", "Measure the span", "[>] cross: Inspect route", "[!] depth: Record depth (reading unavailable)"]) {
    assert.ok(activeFocus.includes(fact), fact);
    assert.ok(!body.includes(fact), fact);
  }
});

test("changing live distance preserves the workspace body across moves and goal changes", () => {
  const ws = workspaceOf({
    summaryRevision: 3,
    goal: "Survey the crossing",
    anchors: [{ id: "crossing", label: "survey marker", location: "(0, 0, 0)", createdAt: 1 }],
    checklist: [{ id: "mapped", status: "done", text: "Map crossing", evidence: "Survey\nrecorded", updatedAt: 2 }],
  });
  const parentProject = workspaceOf({
    workspaceId: "ws_proj", horizon: "project",
    anchors: [{ id: "anc_1", label: "gate", location: "(4, 0, 0)", note: "route entry", createdAt: 1 }],
  });
  const first = mergeWorkingContextFocus({}, ws, undefined, { parentProject, currentPosition: [1, 0, 0] });
  const next = mergeWorkingContextFocus({}, ws, undefined, { parentProject, currentPosition: [12, 0, 0] });
  assert.equal(next.stateBody, first.stateBody);
  assert.match(next.stateBody!, /- Project anchors: anc_1 \[gate\] @ \(4, 0, 0\) \(route entry\)/);
  assert.match(next.stateBody!, /- Project findings: .*The area is flat/);
  assert.match(next.stateBody!, /- Project constraints: Stay within 10 blocks/);
  for (const maxOverviewChars of [700, 800, 900]) {
    const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars };
    assert.equal(renderWorkingContextSplit(ws, limits, { parentProject }).body,
      renderWorkingContextSplit(ws, limits, { parentProject, currentPosition: [123456, 1, 1] }).body,
      'moving near the overview limit ' + maxOverviewChars);
  }
  assert.match(next.stateBody!, /Map crossing \(evidence: Survey recorded\)/);
  assert.match(next.stateSummary!, /~12m/);
  assert.doesNotMatch(next.stateSummary!, /Checklist:/);
  const revised = mergeWorkingContextFocus({}, { ...ws, goal: "Inspect the channel", revision: 4 }, undefined, { parentProject });
  assert.match(revised.stateSummary!, /revision 4/);
  assert.equal(revised.stateBody, first.stateBody);
  assert.match(revised.stateSummary!, /Goal: Inspect the channel/);
  assert.doesNotMatch(revised.stateBody!, /Goal: Survey the crossing/);
});

test("shows suspended stage switch facts while preserving workspace state and the active goal", () => {
  const stage = workspaceOf({ horizon: "stage", goal: "Take measurements" });
  const parentProject = workspaceOf({ workspaceId: "ws_project", horizon: "project" });
  for (const [label, metadata, expected] of [
    ["kind and long reason", {
      switchKind: "blocked",
      switchReason: "Recent readings show the crossing\n  is flooded and the downstream\taccess point is submerged. The latest report confirmed it.",
    }, " [blocked: Recent readings show the crossing is flooded and the downstream access point is submerged....]"],
    ["kind only", { switchKind: "reprioritize" }, " [reprioritize]"],
    ["reason only", { switchReason: "  Readings unavailable\t\n" }, " [reason: Readings unavailable]"],
    ["kind and whitespace-only reason", { switchKind: "blocked", switchReason: " \t\n " }, " [blocked]"],
    ["whitespace-only reason", { switchReason: " \t\n " }, ""],
    ["no switch metadata", {}, ""],
  ] as const) {
    const runtimeFacts = {
      parentProject,
      suspendedStages: [{
        ...workspaceOf({ workspaceId: "ws_paused", lifecycle: "suspended", goal: "Inspect the crossing" }),
        checklistDone: 1,
        checklistTotal: 3,
        ...metadata,
      }],
    };
    const before = structuredClone({ stage, runtimeFacts });
    const lines = renderWorkingContextOverview(stage, undefined, runtimeFacts).split("\n");
    const suspendedLine = lines.indexOf("Suspended stages (1/3):");
    assert.notEqual(suspendedLine, -1, label);
    assert.equal(lines[suspendedLine + 1], `- ws_paused: Inspect the crossing (1/3 done)${expected}`, label);
    assert.equal(lines.find(line => line.startsWith("- Project constraints:")), "- Project constraints: Stay within 10 blocks", label);
    assert.deepEqual(lines.filter(line => line.startsWith("Goal:")), ["Goal: Take measurements"], label);
    assert.deepEqual({ stage, runtimeFacts }, before, label);
  }
});

test("a gap between stages preserves the caller focus and shows only available continuity facts", () => {
  const base = { stateBody: "Caller body", stateSummary: "Caller summary", activeTaskIds: ["t"] };
  assert.equal(mergeNoActiveWorkspaceFocus(base, undefined, { recentUnfinishedSwitches: 1 }), base);
  for (const [label, facts, expectedCount] of [
    ["default window", { recentUnfinishedSwitches: 2 }, "2 unfinished stage switch(es) in the last 30 run(s)"],
    ["explicit window", { recentUnfinishedSwitches: 3, switchWindowRuns: 12 }, "3 unfinished stage switch(es) in the last 12 run(s)"],
  ] as const) {
    const switched = mergeNoActiveWorkspaceFocus(base, undefined, facts);
    assert.equal(switched.stateBody, base.stateBody, label);
    const note = switched.stateSummary?.split("\n").find((line) => line.startsWith("Goal switching fact:")) ?? "";
    assert.equal(note, `Goal switching fact: ${expectedCount}. Brief side-trips can use setDetour and anchors within the active stage without abandoning unfinished steps.`, label);
    assert.doesNotMatch(note, /\b(?:must|should|need to)\b|(?:^|[.!?]\s+)(?:keep|abandon|switch|continue|use)\b/i, label);
  }
  const parentProject = workspaceOf({ horizon: "project", goal: "Survey region" });
  const gap = mergeNoActiveWorkspaceFocus(base, undefined, { parentProject,
    suspendedStages: [{ ...workspaceOf(), workspaceId: "ws_paused", lifecycle: "suspended", goal: "Inspect site" }],
    openAgendas: [{ id: "ag_1", kind: "idea", status: "open", text: "Return to ridge", horizon: "soon", attempts: 0 }],
    openAgendaCount: 8, maxOpenAgendas: 10,
  });
  assert.match(gap.stateBody!, /^Caller body\n\nLong-horizon project .*Survey region/);
  assert.match(gap.stateBody!, /Suspended stages \(1\/3\):\n- ws_paused: Inspect site/);
  assert.match(gap.stateBody!, /Next-stage agenda \(open 8\/10\):\n- ag_1 \[idea, soon\]: Return to ridge/);
  assert.match(gap.stateSummary!, /^Caller summary\n\nNo active stage workspace/);
  assert.deepEqual(gap.activeTaskIds, ["t"]);
});

test("Progress fact surfaces method revisions and top repeated actions factually without prescribing strategy", () => {
  const stage = workspaceOf({
    horizon: "stage",
    goal: "Gather supply",
    lastProgressAt: 1_000,
    checklist: [{ id: "chk_1", text: "Acquire material", status: "active", updatedAt: 1_000 }],
  });
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly facts: Parameters<typeof renderWorkingContextOverview>[2];
    readonly expectedSubstring: string;
    readonly forbidden?: RegExp;
  }> = [
    {
      label: "1 method revision stays below threshold while top actions surface",
      facts: {
        stageWorkspaceId: stage.workspaceId,
        runsSinceLastProgress: 30,
        onlineNowMs: 1_000 + 5 * 60_000,
        methodRevisionsSinceProgress: 1,
        recentActionCounts: [
          { action: "move.explore_toward", count: 9 },
          { action: "world.inspect_box", count: 4 },
        ],
      },
      expectedSubstring:
        "Progress fact: 30 run(s) (~5m online) since last checklist/milestone completion; top actions since last progress: move.explore_toward x9, world.inspect_box x4.",
      forbidden: /method revision/,
    },
    {
      label: "2+ method revisions and top 3 actions render factually",
      facts: {
        stageWorkspaceId: stage.workspaceId,
        runsSinceLastProgress: 45,
        onlineNowMs: 1_000 + 30 * 60_000,
        methodRevisionsSinceProgress: 5,
        recentActionCounts: [
          { action: "move.explore_toward", count: 23 },
          { action: "world.inspect_box", count: 18 },
          { action: "entity.observe", count: 7 },
          { action: "chat.send", count: 2 },
        ],
      },
      expectedSubstring:
        "Progress fact: 45 run(s) (~30m online) since last checklist/milestone completion, 5 method revision(s); top actions since last progress: move.explore_toward x23, world.inspect_box x18, entity.observe x7.",
      forbidden: /chat\.send|\b(?:must|should|switch to|mine|dig)\b/i,
    },
  ];
  for (const entry of cases) {
    const overview = renderWorkingContextOverview(stage, undefined, entry.facts);
    assert.ok(overview.includes(entry.expectedSubstring), `${entry.label}: ${overview}`);
    if (entry.forbidden !== undefined) {
      const progressLine = overview.split("\n").find((l) => l.startsWith("Progress fact:")) ?? "";
      assert.doesNotMatch(progressLine, entry.forbidden, entry.label);
    }
  }
});

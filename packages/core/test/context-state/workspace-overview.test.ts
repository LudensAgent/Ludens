import assert from "node:assert/strict";
import test from "node:test";

import {
  extractWorkspaceAnchorLocations, parseAssetDurability, resolveEffectiveGoalKind,
  resolveResourceMetric,
  type ApproachExpenditureLedgerFact, type WorkingContextApproach,
} from "@ludensagent/core/context-state";
import {
  mergeNoActiveWorkspaceFocus,
  mergeWorkingContextFocus,
  parseAnchorSpace,
  parseAssetCounts,
  parsePosition3D,
  renderWorkingContextOverview,
  renderWorkingContextSplit,
  resolveParentProject,
  workspaceCarriedNeeds,
  type WorkspaceRuntimeFacts,
} from "@ludensagent/core/context-state/workspace-overview.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContext,
} from "@ludensagent/core/context-state/workspace-types.ts";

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

test("extracts typed anchors in workspace order and filters declared spaces", () => {
  const stage = workspaceOf({
    horizon: "stage",
    anchors: [
      { id: "gate", label: "Stage gate", location: "survey:the_upper @ (100, 70, -268)", createdAt: 1 },
      { id: "note", label: "Unlocated", location: "near the ridge", createdAt: 1 },
      { id: "shelf", label: "Shelf", location: "x=104..106, y=68, z=-267", createdAt: 1 },
    ],
  });
  const project = workspaceOf({
    horizon: "project",
    anchors: [
      { id: "gate", label: "Project gate", location: "(90, 75, -270)", createdAt: 1 },
      { id: "lower", label: "Lower gate", location: '{"dimension":"lower","x":100,"y":68,"z":-268}', createdAt: 1 },
      { id: "foreign", label: "Other upper", location: "in other:upper (100, 70, -268)", createdAt: 1 },
      { id: "marker", label: "Marker", location: "marker @ (99, 67, -269)", createdAt: 1 },
    ],
  });
  for (const [label, options, expected] of [
    ["all spaces", undefined, ["gate", "shelf", "lower", "foreign", "marker"]],
    ["same and unqualified", { currentSpace: " SURVEY:UPPER ", knownSpaces: ["upper", "lower"] }, ["gate", "shelf", "marker"]],
    ["explicit mismatch", { currentSpace: "lower", knownSpaces: ["upper", "lower"] }, ["shelf", "lower", "marker"]],
    ["blank current space", { currentSpace: " " }, ["gate", "shelf", "lower", "foreign", "marker"]],
  ] as const) {
    assert.deepEqual(extractWorkspaceAnchorLocations([stage, undefined, project], options).map(({ id }) => id), expected, label);
  }
  const [gate, shelf, marker] = extractWorkspaceAnchorLocations([stage, project], {
    currentSpace: "survey:upper", knownSpaces: ["upper", "lower"],
  });
  assert.deepEqual(gate, {
    id: "gate", label: "Stage gate", location: "survey:the_upper @ (100, 70, -268)",
    coord: [100, 70, -268], space: "survey:the_upper",
  });
  assert.deepEqual(shelf?.coord, [105, 68, -267]);
  assert.equal(marker?.space, undefined);
});

test("renders a bounded local access fact in open workspace focus", () => {
  const fact = `Local access friction fact: ${"x".repeat(310)}`;
  const agenda = [{ id: "agenda_1", text: "Survey route", status: "open", horizon: "soon", kind: "goal", attempts: 0 }] as const;
  for (const [horizon, lifecycle, expected] of [
    ["stage", "open", true],
    ["project", "open", true],
    ["stage", "suspended", false],
    ["project", "closed", false],
  ] as const) {
    const workspace = workspaceOf({
      horizon, lifecycle, agendaItemId: "agenda_1",
      checklist: horizon === "stage" ? [{ id: "step", text: "Survey route", status: "active", updatedAt: 1 }] : undefined,
    });
    const before = structuredClone({ workspace, agenda });
    const facts = { localAccessFrictionFact: `  ${fact}\n `, openAgendas: agenda };
    const line = renderWorkingContextOverview(workspace, undefined, facts)
      .split("\n").find((text) => text.startsWith("Local access friction fact"));
    assert.equal(line, expected ? `${fact.slice(0, 317)}...` : undefined, `${horizon} ${lifecycle}`);
    const split = renderWorkingContextSplit(workspace, undefined, facts);
    assert.equal(split.activeFocus.includes("Local access friction fact"), expected);
    assert.doesNotMatch(split.body ?? "", /Local access friction fact/);
    assert.deepEqual({ workspace, agenda }, before);
  }
  assert.match(mergeNoActiveWorkspaceFocus({}, undefined, {
    parentProject: workspaceOf({ horizon: "project" }), localAccessFrictionFact: "Local access friction fact: 5 nearby executions.",
  }).stateSummary ?? "", /Local access friction fact: 5 nearby executions/);
  assert.doesNotMatch(renderWorkingContextOverview(workspaceOf(), undefined, { localAccessFrictionFact: " \n " }), /Local access friction fact/);
});

test("renders a bounded overview with the workspace revision", () => {
  const text = renderWorkingContextOverview(
    workspaceOf({ taskRef: "task_1" })
  );
  assert.match(text, /Workspace ws_1 \(revision 3, open\)/);
  assert.match(text, /Task: task_1/);
  assert.match(text, /Self-imposed guardrails \(editable via removeConstraintIds\):\n- Stay within 10 blocks/);
  assert.match(text, /Summary: Build a small base/);
  assert.match(
    text,
    /Findings \(editable via removeFindingIds\):\n- \[wf_1\] \(extracted\) The area is flat \[world:site\]/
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
    assert.ok(lines.includes(`- Project guardrails (editable): ${expected}`), expected);
    assert.equal(lines[lines.indexOf("Self-imposed guardrails (editable via removeConstraintIds):") + 1], `- ${expected}`, expected);
  }
  const constraints = [{
    id: "wc_1", text: "Delay transfer ".repeat(25),
    appliesWhen: "low capacity ".repeat(15), revisitWhen: "capacity increases ".repeat(10), evidenceRefs: [],
  }];
  const overview = renderWorkingContextOverview(workspaceOf({ constraints }), undefined, {
    parentProject: workspaceOf({ workspaceId: "ws_project", horizon: "project", constraints }),
  });
  const lines = overview.split("\n");
  const project = lines.find(line => line.startsWith("- Project guardrails (editable): "))?.slice("- Project guardrails (editable): ".length);
  const active = lines[lines.indexOf("Self-imposed guardrails (editable via removeConstraintIds):") + 1].slice(2);
  assert.ok(project && project.length <= 100, project);
  assert.ok(active.length <= 140, active);
  for (const text of [project, active]) assert.match(text, /^Delay.*\[when: low.*; revisit: capacity.*\]$/);
  const shortStatement = workspaceOf({ constraints: [{ ...constraints[0], text: "Wait" }] });
  assert.match(renderWorkingContextOverview(shortStatement), /- Wait \[when: low.*; revisit: capacity.*\]/);

  // Operator constraints switch header away from "Self-imposed", and createdAt renders age in minutes when >= 1m.
  const aged = renderWorkingContextOverview(
    workspaceOf({
      constraints: [
        { id: "wc_operator_1", text: "Stay in bounds", evidenceRefs: [], createdAt: 1_000 },
        { id: "wc_2", text: "Avoid ridge", appliesWhen: "near lava", revisitWhen: "left ridge", evidenceRefs: [], createdAt: 1_000 },
      ],
    }),
    undefined,
    { onlineNowMs: 1_000 + 45 * 60_000 },
  );
  assert.match(aged, /Guardrails \(editable via removeConstraintIds\):\n- Stay in bounds \[45m\]\n- Avoid ridge \[45m; when: near lava; revisit: left ridge\]/);
});

test("an open stage shows its terminal checklist and observed supply shortfalls before the detail budget", () => {
  const needs = [
    ...Array.from({ length: 8 }, (_, i) => ({ resource: `supply-${i}`, quantity: 1 })),
    { resource: "ration", quantity: 5 },
  ];
  const assetCounts = new Map(needs.slice(0, 8).map((need) => [need.resource.replace("-", "_"), 1]));
  assetCounts.set("ration", 2);
  const facts = { assetCounts, storageAssetCounts: new Map([["ration", 8]]), runsSinceLastProgress: 100 };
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

  for (const [label, resource, counts, expected, expectNoShortfalls] of [
    ["qualified need matches unique bare inventory key", "supply:crystal", new Map([["crystal", 8]]), /Declared needs \(reported vs budget\): supply:crystal 8\/10 \[short 2\]/, false],
    ["qualified need met by bare inventory key clears shortfall", "supply:crystal", new Map([["crystal", 10]]), /Declared needs \(reported vs budget\): supply:crystal 10\/10 \[met\]/, true],
    ["qualified need does not cross-match foreign namespace", "supply:crystal", new Map([["other:crystal", 8]]), /Declared needs \(reported vs budget\): supply:crystal 0\/10 \[short 10\]/, false],
    ["qualified need with foreign namespace and bare key stays unknown", "supply:crystal", new Map([["other:crystal", 5], ["crystal", 8]]), /carried quantity unknown/i, false],
    ["qualified need with ambiguous normalized bare keys stays unknown", "lab:Part A", new Map([["part-a", 1], ["part_a", 3]]), /carried quantity unknown/i, false],
    ["qualified need with empty local segment reports zero", "supply:", new Map([["crystal", 8]]), /Declared needs \(reported vs budget\): supply: 0\/10 \[short 10\]/, false],
  ] as const) {
    const overview = renderWorkingContextOverview(
      workspaceOf({ needs: [{ resource, quantity: 10 }] }),
      undefined,
      { reportedAssetCounts: counts }
    );
    assert.match(overview, expected, label);
    if (expectNoShortfalls) {
      assert.doesNotMatch(overview, /shortfalls/i, label);
    }
  }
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
  assert.match(text, /- \[wf_3\] \(extracted\) Conclusion 3 \[ctx-artifact:3\]/);
  assert.match(text, /- \[wf_4\] \(inferred\) Inferred conclusion \[ctx-artifact:4\]/);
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

test("an overflowing body leaves the full character budget available to focus", () => {
  const method = "Compare both readings at the station. ".repeat(6).trim();
  const stage = workspaceOf({
    currentMethod: method,
    constraints: [{ id: "limit", text: "Retain the reference evidence. ".repeat(20), evidenceRefs: [] }],
  });
  const header = "Workspace ws_1 (revision 3, open)";
  const expected = `Current method: ${method}`;
  for (const [label, maxOverviewChars] of [
    ["exact focus fit", expected.length],
    ["room for a short truncation notice", expected.length + 40],
    ["single character", 1],
  ] as const) {
    const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars };
    const { body, activeFocus } = renderWorkingContextSplit(stage, limits);
    assert.ok((body?.length ?? 0) <= maxOverviewChars && activeFocus.length <= maxOverviewChars, label);
    assert.ok(renderWorkingContextOverview(stage, limits).length <= maxOverviewChars, label);
    if (maxOverviewChars >= expected.length) assert.ok(activeFocus.startsWith(expected), label);
    if (maxOverviewChars >= header.length) assert.ok(body?.startsWith(header), label);
  }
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

test("project approaches appear once in the active project or parent header on a single bounded line", () => {
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "project" });
  const base = { id: "app_2", summary: "Map\nthe ridge", declaredAt: 1 };
  for (const [label, approach, expected] of [
    ["no declaration", undefined, undefined],
    ["summary", base, "- Approach (app_2): Map the ridge"],
    ["target", { ...base, targetMilestoneId: "ms_2" }, "- Approach (app_2 -> ms_2): Map the ridge"],
    ["estimate", { ...base, expectedStages: 2 }, "- Approach (app_2, est <=2 stages): Map the ridge"],
    ["single stage", { ...base, expectedStages: 1 }, "- Approach (app_2, est <=1 stage): Map the ridge"],
    ["all fields", { ...base, targetMilestoneId: "ms_2", expectedStages: 2, revisitWhen: "Route\tcloses" },
      "- Approach (app_2 -> ms_2, est <=2 stages): Map the ridge [revisit: Route closes]"],
  ] as const) {
    const project = workspaceOf({ workspaceId: "project", horizon: "project", approach });
    for (const active of [stage, project]) {
      const overview = renderWorkingContextOverview(active, undefined, { parentProject: project });
      const lines = overview.split("\n").filter(line => line.startsWith("- Approach ("));
      assert.deepEqual(lines, expected ? [expected] : [], `${label}, active ${active.horizon}`);
    }
  }
  const approach: WorkingContextApproach = { ...base, summary: "s".repeat(240), revisitWhen: "r".repeat(240) };
  const project = workspaceOf({ workspaceId: "project", horizon: "project", approach });
  const line = renderWorkingContextOverview(stage, undefined, { parentProject: project }).split("\n").find(row => row.startsWith("- Approach ("));
  assert.ok(line && line.length <= 160, line);
  assert.match(line, /s+.*\[revisit: r+.*\]$/);
  // These budgets end at the approach row while later project details still need clipping.
  for (const maxOverviewChars of [224, 225, 226]) {
    const gap = mergeNoActiveWorkspaceFocus({}, { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars }, { parentProject: project });
    const bounded = gap.stateBody?.split("\n").find(row => row.startsWith("- Approach ("));
    assert.ok(bounded && bounded.length <= 160, `${maxOverviewChars}: ${bounded}`);
  }
});

test("the matching project's expenditure ledger stays bounded and uses only observed facts", () => {
  const parentProject = workspaceOf({ workspaceId: "project", horizon: "project" });
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "project" });
  const ledger: ApproachExpenditureLedgerFact = {
    projectWorkspaceId: "project", approachId: "app_2", targetMilestoneId: "ms_1", expectedStages: 2,
    closedStagesWithoutMilestone: 3, stagesSinceLastRetrospective: 2, totalOnlineMs: 720_000,
    reworkAndUpkeepOnlineMs: 180_000, totalMovementOnlineMs: 120_000, totalKnownCommuteM: 45,
    detourCount: 1, setbackCount: 2, byGoalKind: { exploration: { stages: 1, onlineMs: 180_000 } },
    topLosses: [
      { resource: "seal", kind: "count", totalConsumed: 6, meanPerStage: 2, verifiedStageRunway: 0 },
      { resource: "probe", kind: "durability", totalConsumed: 9, meanPerStage: 3 },
    ],
  };
  const full = "- Approach ledger (app_2): 3 closed stages without milestone progress, ~12min online, ~3min rework/upkeep, " +
    "45m known commute, 2 setbacks, losses: seal -6 units (runway 0 stg), probe -9 dur";
  const minimal = "- Approach ledger: 1 closed stage without milestone progress, ~30sec online, 0min rework/upkeep";
  const fractional = "- Approach ledger (app_2): 3 closed stages without milestone progress, ~12min online, ~3min rework/upkeep, <1m known commute, 1 setback";
  for (const [label, approachLedgerFact, expected] of [
    ["matching", ledger, full], ["absent", undefined, undefined],
    ["other project", { ...ledger, projectWorkspaceId: "other" }, undefined],
    ["zero closed stages", { ...ledger, closedStagesWithoutMilestone: 0 }, undefined],
    ["sub-meter commute", { ...ledger, totalKnownCommuteM: 0.4, setbackCount: 1, topLosses: [] }, fractional],
    ["one closed stage", { ...ledger, approachId: undefined, closedStagesWithoutMilestone: 1, totalOnlineMs: 30_000,
      reworkAndUpkeepOnlineMs: 0, totalKnownCommuteM: 0, setbackCount: 0, topLosses: [] }, minimal],
  ] as const) {
    const facts = { parentProject, approachLedgerFact };
    for (const workspace of [parentProject, stage]) {
      const overview = renderWorkingContextOverview(workspace, undefined, facts);
      const split = renderWorkingContextSplit(workspace, undefined, facts);
      const gap = mergeNoActiveWorkspaceFocus({}, undefined, facts);
      for (const view of [overview, split.activeFocus, gap.stateSummary ?? ""]) {
        assert.deepEqual(view.split("\n").filter(row => row.startsWith("- Approach ledger")), expected ? [expected] : [], `${label}, ${workspace.horizon}`);
      }
      assert.doesNotMatch(split.body ?? "", /Approach ledger/, label);
    }
  }
  const long = { ...ledger, topLosses: [{ ...ledger.topLosses[0], resource: "multiline\n".repeat(90) }] };
  const overview = renderWorkingContextOverview(stage, undefined, { parentProject, approachLedgerFact: long });
  const line = overview.split("\n").find(row => row.startsWith("- Approach ledger"));
  assert.ok(line && line.length <= 420 && line.includes("runway 0 stg"), line);
  const short = { ...ledger, topLosses: [{ ...ledger.topLosses[0], verifiedStageRunway: 1 }] };
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 520 };
  const current = renderWorkingContextSplit(stage, limits, { parentProject, approachLedgerFact: short });
  assert.match(current.activeFocus, /runway 1 stg\)/);
  assert.equal(current.body, renderWorkingContextSplit(stage, limits, { parentProject, approachLedgerFact: long }).body);
  assert.equal(current.body, renderWorkingContextSplit(stage, limits, { parentProject }).body, "adding the ledger preserves the tight parent header");
  const tiny = mergeNoActiveWorkspaceFocus({}, { ...limits, maxOverviewChars: 67 }, { parentProject, approachLedgerFact: short });
  assert.doesNotMatch(tiny.stateSummary ?? "", /Approach ledger/);
  assert.equal(tiny.stateBody, "Long-horizon project project (rev 3, open): Build a small base\n...");
});

test("the approach ledger reports observed reaffirmations without milestone progress", () => {
  const parentProject = workspaceOf({ workspaceId: "project", horizon: "project" });
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "project" });
  const base: ApproachExpenditureLedgerFact = {
    projectWorkspaceId: "project", closedStagesWithoutMilestone: 2, stagesSinceLastRetrospective: 2,
    totalOnlineMs: 120_000, reworkAndUpkeepOnlineMs: 60_000, totalMovementOnlineMs: 0,
    totalKnownCommuteM: 0, detourCount: 0, setbackCount: 0, byGoalKind: {}, topLosses: [],
  };
  const withoutReaffirm = "- Approach ledger: 2 closed stages without milestone progress, ~2min online, ~1min rework/upkeep";
  for (const [label, fact, expected] of [
    ["one reaffirmation", { ...base, reaffirmsWithoutMilestone: 1 }, `${withoutReaffirm}, 1 reaffirm`],
    ["repeated reaffirmations", { ...base, reaffirmsWithoutMilestone: 2 }, `${withoutReaffirm}, 2 reaffirms`],
    ["reaffirmations follow setbacks", { ...base, setbackCount: 3, reaffirmsWithoutMilestone: 2 },
      `${withoutReaffirm}, 3 setbacks, 2 reaffirms`],
    ["zero reaffirmations", { ...base, reaffirmsWithoutMilestone: 0 }, withoutReaffirm],
    ["absent reaffirmations", base, withoutReaffirm],
  ] as const) {
    for (const workspace of [parentProject, stage]) {
      const line = renderWorkingContextOverview(workspace, undefined, { parentProject, approachLedgerFact: fact })
        .split("\n").find(row => row.startsWith("- Approach ledger"));
      assert.equal(line, expected, `${label}, ${workspace.horizon}`);
    }
  }
});

test("project headers prefer the four most recent anchors in the observed space and count omissions", () => {
  const locations = [
    "alpha @ 1,2,3", "beta (1,2,3)", "ns:the_ALPHA @ (1,2,3)", "the-alpha -1,2,3",
    "alpha (1,2,3)", "1,2,3", "alpha @ 1,2,3", "gamma @ 1,2,3", "beta @ 1,2,3", "(1,2,3)",
  ];
  const sharedLocalName = ["upper", "atlas:upper", "atlas:upper", "atlas:upper", "atlas:upper"]
    .map(space => `${space} @ 1,2,3`);
  const stage = workspaceOf({ horizon: "stage" });
  for (const [label, input, currentSpace, expected, overflow, knownSpaces] of [
    ["five matches", locations, "ns:alpha", ["a3", "a4", "a5", "a7"], " (+6 more)"],
    ["one conflicting namespace", locations, "survey:alpha", ["a1", "a4", "a5", "a7"], " (+6 more)"],
    ["two matches interleaved with recent others", locations, "THE-BETA", ["a2", "a6", "a9", "a10"], " (+6 more)"],
    ["no matches", locations, "delta", ["a6", "a8", "a9", "a10"], " (+6 more)"],
    ["no observed space", locations, undefined, ["a7", "a8", "a9", "a10"], " (+6 more)"],
    ["catalog excludes implicit spaces", locations, "alpha", ["a7", "a8", "a9", "a10"], " (+6 more)", []],
    ["explicit space outranks same-name landmarks", ["upper: 1,2,3", ...Array(4).fill("upper @ 1,2,3") as string[]],
      "upper", ["a1", "a3", "a4", "a5"], " (+1 more)", []],
    ["at the cap", locations.slice(0, 4), "alpha", ["a1", "a2", "a3", "a4"], undefined],
    ["only the older unqualified anchor matches", sharedLocalName, "survey:upper", ["a1", "a3", "a4", "a5"], " (+1 more)"],
    ["all local names and namespaces match", sharedLocalName, "atlas:the-upper", ["a2", "a3", "a4", "a5"], " (+1 more)"],
  ] as const) {
    const anchors = input.map((location, i) => ({ id: `a${i + 1}`, label: "Marker", location, createdAt: i }));
    const parentProject = workspaceOf({ workspaceId: "project", horizon: "project", anchors });
    const facts = { parentProject, currentSpace, knownSpaces, isMacroRetrospective: true };
    const split = renderWorkingContextSplit(stage, undefined, facts);
    const idle = mergeNoActiveWorkspaceFocus({}, undefined, { parentProject, currentSpace, knownSpaces });
    for (const view of [renderWorkingContextOverview(stage, undefined, facts),
      [split.body, split.activeFocus].join("\n"), [idle.stateBody, idle.stateSummary].join("\n")]) {
      const line = view.split("\n").find(row => row.includes("Project anchors:") && row.includes("[Marker]"));
      assert.ok(line, label);
      assert.deepEqual(Array.from(line.matchAll(/\b(a\d+) \[Marker\]/g), match => match[1]), expected, label);
      assert.equal(line.match(/ \(\+\d+ more\)$/)?.[0], overflow, label);
    }
    assert.ok(split.body?.split("\n").some(row => row.startsWith("- Project anchors:") && row.includes("[Marker]")), `${label}: cached body holds project anchors`);
    assert.ok(!split.activeFocus.includes("[Marker]"), `${label}: activeFocus omits full anchor descriptions`);
    assert.ok(idle.stateBody?.split("\n").some(row => row.startsWith("- Project anchors:") && row.includes("[Marker]")), `${label}: idle body holds project anchors`);
    assert.ok(!(idle.stateSummary ?? "").includes("[Marker]"), `${label}: idle summary omits full anchor descriptions`);
    for (const maxOverviewChars of [650, 1_200]) {
      const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars };
      const moved = { ...facts, currentPosition: [123456, 0, 0] as const };
      assert.equal(renderWorkingContextSplit(stage, limits, moved).body,
        renderWorkingContextSplit(stage, limits, facts).body, `${label}: stage body invariant across moves at ${maxOverviewChars}`);
      assert.equal(mergeNoActiveWorkspaceFocus({}, limits, moved).stateBody,
        mergeNoActiveWorkspaceFocus({}, limits, facts).stateBody, `${label}: idle body invariant across moves at ${maxOverviewChars}`);
    }
  }
});

test("project headers deduplicate spatially clustered same-space anchors while preserving cache invariance", () => {
  const stage = workspaceOf({ horizon: "stage" });
  const clusteredInCurrentSpace = [
    "other @ (0,64,0)",
    "region_a @ (-141,61,-357)",
    "region_a @ (-211,41,-107)",
    "region_a @ (18,63,-33)",
    "region_a @ (18,64,-168)",
    "region_a @ (16,64,-32)",
    "region_a @ (9,57,-31)",
  ];
  const exactBoundary = [
    "region_a @ (100,0,0)",
    "region_a @ (200,0,0)",
    "region_a @ (300,0,0)",
    "region_a @ (0,0,0)",
    "region_a @ (32,0,0)",
  ];
  const justOutsideBoundary = [
    "region_a @ (100,0,0)",
    "region_a @ (200,0,0)",
    "region_a @ (300,0,0)",
    "region_a @ (0,0,0)",
    "region_a @ (32.1,0,0)",
  ];
  const verticalSeparation = [
    "region_a @ (100,0,0)",
    "region_a @ (200,0,0)",
    "region_a @ (300,0,0)",
    "region_a @ (0,30,0)",
    "region_a @ (0,64,0)",
  ];
  const crossSpaceSameCoords = [
    "region_a @ (100,0,0)",
    "region_a @ (0,0,0)",
    "region_b @ (0,0,0)",
    "region_c @ (0,0,0)",
    "region_d @ (0,0,0)",
  ];
  const backfillWhenFewerThanFourClusters = [
    "other @ (0,64,0)",
    "region_a @ (18,63,-33)",
    "region_a @ (18,64,-168)",
    "region_a @ (16,64,-32)",
    "region_a @ (9,57,-31)",
  ];
  const unspacedAndNonCoordinate = [
    "(100,0,0)",
    "(200,0,0)",
    "west ridge landmark",
    "(0,0,0)",
    "(5,0,0)",
  ];
  for (const [label, input, currentSpace, expected, overflow] of [
    ["collapses 3 near-duplicate portal anchors to newest and reveals distant anchors",
      clusteredInCurrentSpace, "region_a", ["a2", "a3", "a5", "a7"], " (+3 more)"],
    ["exact 32m Euclidean distance clusters into one slot",
      exactBoundary, "region_a", ["a1", "a2", "a3", "a5"], " (+1 more)"],
    ["32.1m Euclidean distance remains distinct",
      justOutsideBoundary, "region_a", ["a2", "a3", "a4", "a5"], " (+1 more)"],
    ["34m vertical separation stays distinct even at identical XZ",
      verticalSeparation, "region_a", ["a2", "a3", "a4", "a5"], " (+1 more)"],
    ["different spaces at identical coordinates are not deduplicated against each other",
      crossSpaceSameCoords, undefined, ["a2", "a3", "a4", "a5"], " (+1 more)"],
    ["backfills newest clustered same-space anchors when fewer than 4 clusters exist",
      backfillWhenFewerThanFourClusters, "region_a", ["a2", "a3", "a4", "a5"], " (+1 more)"],
    ["unspaced coordinates deduplicate within 32m while non-coordinate anchors stay distinct",
      unspacedAndNonCoordinate, undefined, ["a1", "a2", "a3", "a5"], " (+1 more)"],
  ] as const) {
    const anchors = input.map((location, i) => ({ id: `a${i + 1}`, label: "Marker", location, createdAt: i }));
    const parentProject = workspaceOf({ workspaceId: "project", horizon: "project", anchors });
    const facts = { parentProject, currentSpace, isMacroRetrospective: true };
    const split = renderWorkingContextSplit(stage, undefined, facts);
    const idle = mergeNoActiveWorkspaceFocus({}, undefined, { parentProject, currentSpace });
    for (const view of [
      renderWorkingContextOverview(stage, undefined, facts),
      [split.body, split.activeFocus].join("\n"),
      [idle.stateBody, idle.stateSummary].join("\n"),
    ]) {
      const line = view.split("\n").find(row => row.includes("Project anchors:") && row.includes("[Marker]"));
      assert.ok(line, label);
      assert.deepEqual(Array.from(line.matchAll(/\b(a\d+) \[Marker\]/g), match => match[1]), expected, label);
      assert.equal(line.match(/ \(\+\d+ more\)$/)?.[0], overflow, label);
    }
    assert.ok(split.body?.split("\n").some(row => row.startsWith("- Project anchors:") && row.includes("[Marker]")), `${label}: cached body holds project anchors`);
    assert.ok(!split.activeFocus.includes("[Marker]"), `${label}: activeFocus omits full anchor descriptions`);
    for (const maxOverviewChars of [650, 1_200]) {
      const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars };
      const moved = { ...facts, currentPosition: [500, 64, -500] as const };
      assert.equal(
        renderWorkingContextSplit(stage, limits, moved).body,
        renderWorkingContextSplit(stage, limits, facts).body,
        `${label}: stage body invariant across moves at ${maxOverviewChars}`
      );
      assert.equal(
        mergeNoActiveWorkspaceFocus({}, limits, moved).stateBody,
        mergeNoActiveWorkspaceFocus({}, limits, facts).stateBody,
        `${label}: idle body invariant across moves at ${maxOverviewChars}`
      );
    }
  }
});

test("a bounded project anchor line reserves the omission count without splitting it", () => {
  const heading = "Long-horizon project p (rev 1, open): Map";
  const parentProject = workspaceOf({
    workspaceId: "p", revision: 1, horizon: "project", goal: "Map", constraints: [], findings: [],
    anchors: Array.from({ length: 6 }, (_, i) => ({
      id: `a${i + 1}`, label: "L".repeat(80), location: "A".repeat(120), note: "N".repeat(48), createdAt: i,
    })),
  });
  for (const [label, maxOverviewChars, ending] of [
    ["prefix only", heading.length + 8, "\n- Pr..."],
    ["clipped anchor fields", heading.length + 55, " (+2 more)..."],
    ["compact header", 900, " (+2 more)"],
  ] as const) {
    const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars };
    const { stateBody } = mergeNoActiveWorkspaceFocus({}, limits, { parentProject });
    assert.ok(stateBody && stateBody.startsWith(heading), label);
    assert.ok(stateBody.endsWith(ending), `${label}: ${stateBody}`);
    assert.ok(stateBody.length <= maxOverviewChars, label);
  }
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
      anchors: Array.from({ length: input.length > 3 ? 6 : 1 }, (_, index) => ({
        id: `anc_${index}`, label: "Survey marker ".repeat(5),
        location: "A long description of the survey marker location. ".repeat(2),
        note: "The marker was logged during the initial site survey.", createdAt: 1,
      })),
      milestones: Array.from({ length: 6 }, (_, index) => ({
        id: `ms_${index}`, title: "Record evidence of access conditions. ".repeat(2), status: "pending", updatedAt: 1,
      })),
      findings: [],
    });
    const overview = renderWorkingContextOverview(stage, undefined, { parentProject, isMacroRetrospective: true });
    const headerLength = overview.indexOf("\nWorkspace ws_1 ");
    assert.ok(headerLength > 0 && headerLength <= Math.max(budget, 1_800), `${label}: ${headerLength} characters`);
    const headerLines = overview.slice(0, headerLength).split("\n");
    const anchorsIndex = headerLines.findIndex(line => line.startsWith("- Project anchors:"));
    assert.notEqual(anchorsIndex, -1, label);
    if (input.length > 3) assert.match(headerLines[anchorsIndex], / \(\+2 more\)$/, label);
    assert.equal(headerLines[anchorsIndex + 1], `- Project guardrails (editable): ${expected}`, label);
    const activeOverview = renderWorkingContextOverview(stage, undefined, { parentProject });
    const activeHeaderLength = activeOverview.indexOf("\nWorkspace ws_1 ");
    assert.ok(activeHeaderLength > 0 && activeHeaderLength <= budget, `${label} active: ${activeHeaderLength} characters`);
    assert.doesNotMatch(activeOverview.slice(0, activeHeaderLength), /- Project anchors:/, label);
    assert.ok(activeOverview.slice(0, activeHeaderLength).includes(`- Project guardrails (editable): ${expected}`), label);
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
  assert.ok(merged.stateSummary?.startsWith("Caller summary"));
  assert.match(merged.stateBody ?? "", /Workspace ws_1 \(revision 3, open\)/);
  assert.deepEqual(merged.activeTaskIds, ["task_1", "task_2"]);
  assert.equal(merged.stateSummary?.includes("ws_2"), false);
  assert.equal(merged.stateBody?.includes("ws_2"), false);

  const noBase = mergeWorkingContextFocus(
    {},
    workspaceOf()
  );
  assert.equal("activeTaskIds" in noBase, false);
  assert.match(noBase.stateBody ?? "", /Workspace ws_1/);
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
    { label: "two ranged axes", input: "15..16,64..65,-32", expected: [15.5, 64.5, -32] },
    { label: "three ranged axes", input: "(78..85,64..65,-226..-221)", expected: [81.5, 64.5, -223.5] },
    { label: "labeled reversed and decimal ranges", input: "x=-1.5..2.5; y=65..64; z=-8..-2", expected: [0.5, 64.5, -5] },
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

test("parseAnchorSpace reads explicit spaces and leaves coordinate labels and landmarks unqualified", () => {
  const catalog = ["atlas:surface", "atlas:the_cavern", "atlas:the_ridge"];
  for (const [location, expected, knownSpaces] of [
    ['json marker {"x":1,"y":2,"z":3,"space":"  upper  ","dimension":"lower"}', "upper", []],
    ['{"space":" ","dimension":"survey:lower"}', "survey:lower"],
    ['{"space":3,"dimension":null}', undefined],
    ["surface @-24,-60,-207", "surface"],
    ["the_cavern @16,61,-41", "the_cavern"],
    ["atlas:upper @ 0,3,4", "atlas:upper"],
    ["upper @ 15..16,64..65,-32", "upper"],
    ["Frontier @ x=-1..1, y=2, z=3..7", "Frontier"],
    ["north_gate @ 1,2,3", "north_gate"],
    ["north_gate @ 1,2,3", "north_gate", ["north_gate"]],
    ["the_cavern @ 10, 64, -20", "the_cavern", catalog],
    ["atlas:the_cavern @ 10, 64, -20", "atlas:the_cavern", catalog],
    ["beacon @15,64,-32", undefined, catalog],
    ["atlas:transit_gate @15,64,-32", undefined, catalog],
    ["transit_gate @15..16,64..65,-32", undefined, catalog],
    ["survey_station @77,67,-241", undefined, catalog],
    ["Northern Gate @ (1, 2, 3)", undefined, catalog],
    ["survey:west-gate @ 1..3,2,3", "survey:west-gate"],
    ["in Northern Gate @ 1,2,3", "Northern Gate", []],
    ["Northern Gate: 1,2,3", "Northern Gate", []],
    ["atlas:the_cavern @ 16, 61, -41", "atlas:the_cavern"],
    ["Upper Deck @ (1, 2, 3)", "Upper Deck"],
    ["space_alpha @15,64,-32", "space_alpha"],
    ["the_lower (25,57,-161)", "the_lower"],
    ["ns:zone_2 @ (1,2,3)", "ns:zone_2"],
    ["zone_2 -1,+2,-3", "zone_2"],
    ["77,66,-241", undefined],
    ["(10, 20, 30)", undefined],
    ['upper @ {"x":1,"y":2,"z":3}', "upper"],
    ["upper @ x=1, y=2, z=3", "upper"],
    ["survey:upper: (1, 2, 3)", "survey:upper"],
    ["upper: 1,2,3", "upper"],
    ["in survey:lower (1, 2, 3)", "survey:lower"],
    ["in Survey Hall (1, 2, 3)", "Survey Hall"],
    ["x: 1, y: 2, z: 3", undefined],
    ["x=1, y=2, z=3", undefined],
    ["pos: 1,2,3", undefined],
    ["Coords: (1, 2, 3)", undefined],
    ["at (1, 2, 3)", undefined],
    ["near 1,2,3", undefined],
    ["near (1,2,3)", undefined],
    ["in near (1,2,3)", "near", []],
    ["near: (1,2,3)", "near", []],
    ["around (1, 2, 3)", undefined],
    ["from 1,2,3", undefined],
    ["to 1,2,3", undefined],
    ["by (1, 2, 3)", undefined],
    ["nearby (1, 2, 3)", "nearby"],
    ["(1, 2, 3) in lower", undefined],
    ["upper @ base", undefined],
    ["gate @ near (1, 2, 3)", undefined],
    ["landmark", undefined],
    ["{bad json}", undefined],
    ["", undefined],
  ] as const) {
    assert.equal(parseAnchorSpace(location, knownSpaces), expected, location);
  }
});

test("carried durability sums wear readings by resource and distinguishes unknown inventory from an empty ledger", () => {
  const totals = new Map([
    ["lab:Survey-Probe", { remaining: 142, maximum: 250, stacks: 1 }],
    ["lab:Survey Probe", { remaining: 50, maximum: 250, stacks: 1 }],
  ]);
  const qualified = new Map([
    ["lab:probe", { remaining: 10, maximum: 20, stacks: 1 }],
    ["survey:probe", { remaining: 15, maximum: 30, stacks: 1 }],
  ]);
  const stacks = [
    { name: "lab:Survey-Probe", count: 1, durabilityUsed: 108, maxDurability: 250 },
    { resourceId: "lab:Survey Probe", count: 1, durability: 50, maxDurability: 250 },
    { name: "fiber", count: 4 },
  ];
  for (const [label, input, expected] of [
    ["slot text", "lab:Survey-Probe x1 (142/250) [s36], lab:Survey Probe x1 (50/250) [s37], fiber x4 [s1:2,s2:2] (3 empty, e.g. s9,s10)", totals],
    ["structured stacks", stacks, totals],
    ["distinct qualified stacks", "lab:probe x1 (10/20), survey:probe x1 (15/30)", qualified],
    ["distinct qualified JSON", [
      { id: "lab:probe", durability: 10, maxDurability: 20 },
      { id: "survey:probe", durability: 15, maxDurability: 30 },
    ], qualified],
    ["shared display name", [
      { name: "probe", resourceId: "lab:probe", durability: 10, maxDurability: 20 },
      { name: "probe", resourceId: "survey:probe", durability: 15, maxDurability: 30 },
    ], qualified],
    ["distinct punctuation", "lab:probe-a x1 (10/20), lab:probe_a x1 (15/30)", new Map([
      ["lab:probe-a", { remaining: 10, maximum: 20, stacks: 1 }],
      ["lab:probe_a", { remaining: 15, maximum: 30, stacks: 1 }],
    ])],
    ["qualified alias before unqualified ID", { resourceId: "probe", id: " lab:probe ", durability: 10, maxDurability: 20 },
      new Map([["lab:probe", { remaining: 10, maximum: 20, stacks: 1 }]])],
    ["unqualified fallback", { resourceId: " ", id: " meter ", name: "probe", durability: 10, maxDurability: 20 },
      new Map([["meter", { remaining: 10, maximum: 20, stacks: 1 }]])],
    ["missing namespace", ":probe x1 (3/5)", new Map()],
    ["multiple copies in one text stack", "gauge x2 (3/50) [s1], gauge x1 (35/100) [s2]",
      new Map([["gauge", { remaining: 41, maximum: 200, stacks: 2, minRemaining: 3, minMaximum: 50 }]])],
    ["keyed stack of copies", { "lab:gauge": { count: 2, durabilityUsed: 47, maxDurability: 50 } },
      new Map([["lab:gauge", { remaining: 6, maximum: 100, stacks: 1 }]])],
    ["inventory object", { items: stacks }, totals],
    ["tagged JSON", `json inventory.v1 ${JSON.stringify({ items: stacks })}`, totals],
    ["single depleted tool", { id: "lab:meter", durability: 0, maxDurability: 20 }, new Map([["lab:meter", { remaining: 0, maximum: 20, stacks: 1 }]])],
    ["no wear in stack text", "fiber x2 [s10]", new Map()],
    ["count map", { fiber: 4 }, new Map()],
    ["empty list", [], new Map()],
    ["vacant slots", [null], new Map()],
    ["explicitly empty inventory", "empty (2 empty, e.g. s9,s10)", new Map()],
    ["invalid text readings", "probe x1 (9/0), probe x1 (11/10), probe x1 (-1/10)", new Map()],
    ["missing local resource name", "lab: x1 (3/5), fiber x2", new Map()],
    ["invalid structured readings", [
      { name: "probe", count: 1, maxDurability: -2, durability: 0 },
      { name: "probe", count: 1, maxDurability: 10, durabilityUsed: -2 },
      { name: "probe", count: 1, maxDurability: 10, durabilityUsed: 12 },
      { name: "probe", count: 1, maxDurability: Infinity, durability: 2 },
      { name: "probe", count: 1, maxDurability: 10, durability: NaN },
      { name: "probe", count: 1, maxDurability: 10 },
      { name: "probe", count: 0, maxDurability: 10, durability: 5 },
    ], new Map()],
    ["opaque text", "inventory unavailable", undefined],
    ["incomplete text", "probe x1 (3/5), ...", undefined],
    ["truncated capacity suffix", "probe x1 (3/5) [s1] (2 empty…", undefined],
    ["opaque object envelope", '{"status":{"message":"unknown"}}', undefined],
    ["unknown stack", [{ label: "unreadable" }], undefined],
    ["unreadable list entry", ["unreadable"], undefined],
    ["unreadable count", { fiber: "unknown" }, undefined],
    ["negative stack count", [{ name: "probe", count: -1, maxDurability: 10, durability: 2 }], undefined],
    ["malformed JSON", "json inventory.v1 [{", undefined],
  ] as const) {
    assert.deepEqual(parseAssetDurability(input), expected, label);
  }
});

test("partial inventory text and structured entries preserve visible durability", () => {
  const wear = new Map([["pick", { remaining: 12, maximum: 250, stacks: 1 }]]);
  const pick = { name: "pick", count: 1, durability: 12, maxDurability: 250 };
  for (const [label, input, expected] of [
    ["omission count", "pick x1 (12/250) [s1], ingot x3 [s2], +2 more (2 empty)", wear],
    ["Unicode ellipsis", "pick x1 (12/250)…", wear],
    ["ASCII ellipsis", "pick x1 (12/250), chestplate x1 (4/...", wear],
    ["malformed JSON with readable text", "json inventory.v1 {invalid}, pick x1 (12/250)", wear],
    ["serialized array with an invalid item", '[false, {"name":"pick","count":1,"durability":12,"maxDurability":250}]', wear],
    ["array with invalid items", [false, null, { count: 2 }, { ...pick, count: -1 }, pick], wear],
    ["record with an invalid item", { pick: { count: 1, durability: 12, maxDurability: 250 }, unknown: false }, wear],
    ["only supplies", "ingot x3, +2 more", undefined],
    ["only invalid entries", [false], undefined],
    ["explicitly empty", "empty (2 empty)…", new Map()],
  ] as const) {
    assert.deepEqual(parseAssetDurability(input, "partial"), expected, label);
    assert.equal(parseAssetDurability(input, "complete"), undefined, label);
  }
});

test("text and structured inventories preserve resource paths in durability and complete counts", () => {
  for (const [path, sibling] of [
    ["lab:tools/probe", "lab:probe-a"],
    ["lab:cafe\u0301/probe", "cafe\u0301:wire"],
    ["实验:仪器/探针２", "实验:探针-a"],
  ]) {
    const text = `${path} x1 (3/5), ${sibling} x1 (1/2)`;
    const stacks = [
      { id: path, count: 1, durability: 3, maxDurability: 5 },
      { id: sibling, count: 1, durability: 1, maxDurability: 2 },
    ];
    for (const input of [text, stacks]) {
      assert.deepEqual(parseAssetDurability(input), new Map([
        [path, { remaining: 3, maximum: 5, stacks: 1 }],
        [sibling, { remaining: 1, maximum: 2, stacks: 1 }],
      ]), text);
      assert.deepEqual(parseAssetCounts(input, "complete"), new Map([[path, 1], [sibling, 1]]), text);
    }
  }
});

test("text and structured stacks use the same qualified ID and partial count key", () => {
  for (const [id, partial] of [
    ["lab:tools/probe", "tools/probe"],
    ["lab:cafe\u0301/probe", "cafe\u0301/probe"],
    ["cafe\u0301:probe", "probe"],
  ] as const) {
    const stacks = [{ name: "Probe", id, count: 1, durability: 3, maxDurability: 5 }];
    for (const input of [`${id} x1 (3/5)`, stacks]) {
      assert.deepEqual(parseAssetCounts(input, "complete"), new Map([[id, 1]]), id);
      assert.deepEqual(parseAssetCounts(input, "partial"), new Map([[partial, 1]]), id);
      assert.deepEqual(parseAssetDurability(input), new Map([[id, { remaining: 3, maximum: 5, stacks: 1 }]]), id);
    }
  }
});

test("malformed resource IDs invalidate complete counts and are skipped in partial observations", () => {
  for (const id of ["lab:", ":probe", "/probe", "probe/"]) {
    const stacks = [
      { id, count: 1, durability: 3, maxDurability: 5 },
      { id: "wire", count: 2, durability: 4, maxDurability: 5 },
    ];
    const text = `${id} x1 (3/5), wire x2 (4/5)`;
    const counts = { [id]: 1, wire: 2 };
    for (const input of [text, stacks, counts]) {
      assert.equal(parseAssetCounts(input, "complete"), undefined, id);
      assert.deepEqual(parseAssetCounts(input), new Map([["wire", 2]]), id);
    }
    for (const input of [text, stacks]) {
      assert.deepEqual(parseAssetDurability(input), new Map([["wire", { remaining: 8, maximum: 10, stacks: 1 }]]), id);
    }
    assert.deepEqual(parseAssetDurability(counts), new Map(), id);
  }
});

test("canonical inventory IDs distinguish stacks with the same colon-bearing display name", () => {
  const stacks = [
    { name: "Probe: standard", resourceId: "probe_a", count: 1, durability: 2, maxDurability: 5 },
    { name: "Probe: standard", resourceId: "probe_b", count: 3, durability: 4, maxDurability: 5 },
  ];
  assert.deepEqual(parseAssetCounts(stacks, "complete"), new Map([["probe_a", 1], ["probe_b", 3]]));
  assert.deepEqual(parseAssetDurability(stacks), new Map([
    ["probe_a", { remaining: 2, maximum: 5, stacks: 1 }],
    ["probe_b", { remaining: 12, maximum: 15, stacks: 1 }],
  ]));
});

test("parseAssetCounts sums stacks, handles empty/json, and stays undefined on opaque text", () => {
  const multiStack = parseAssetCounts(
    "pick x1 (240/250) [s36], pouch x12 [s37], ingot x64 [s38], ingot x18 [s39] (32 empty, e.g. s9,s10)"
  );
  assert.ok(multiStack !== undefined);
  assert.equal(multiStack.get("pick"), 1);
  assert.equal(multiStack.get("pouch"), 12);
  assert.equal(multiStack.get("ingot"), 82);

  const fullSummary = parseAssetCounts(
    "ore x7 [s9], pouch x2 [s10] (0 empty — INVENTORY FULL (slots 9..44))"
  );
  assert.ok(fullSummary !== undefined);
  assert.equal(fullSummary.get("ore"), 7);
  assert.equal(fullSummary.get("pouch"), 2);

  const emptySummary = parseAssetCounts("empty (36 empty, e.g. s9,s10)");
  assert.ok(emptySummary !== undefined);
  assert.equal(emptySummary.size, 0);

  const jsonArray = parseAssetCounts(
    '[{"name":"Fiber Spool","count":8},{"resource":"fiber-spool","quantity":4}]'
  );
  assert.ok(jsonArray !== undefined);
  assert.equal(jsonArray.get("fiber_spool"), 12);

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
  const fallbackText = parseAssetCounts("{not-json}, survey_marker x5, +3 more");
  assert.equal(fallbackText?.get("survey_marker"), 5);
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
      { resource: "pick", quantity: 1, note: "deep ore" },
      { resource: "pouches", quantity: 16 },
      { resource: "ration", quantity: 5 },
    ],
  });

  // Without runtime facts: honest budget-only fallback, no fabricated counts or distances.
  const withoutFacts = renderWorkingContextOverview(ws);
  assert.match(
    withoutFacts,
    /Declared needs \(budget only, not owned\): pick x1 \(deep ore\), pouches x16, ration x5/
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
        ["pick", 1],
        ["pouch", 4],
      ]),
    }
  );
  const text = merged.stateSummary ?? "";
  assert.match(
    text,
    /- anc_1 \[mine_mouth\]: \(-539, 67, 133\) \[~2m, dx=-2, dy=0, dz=0\] — surface entrance/
  );
  assert.match(
    text,
    /- anc_2 \[deep_frontier\]: \(-539, 49, 133\) \[~18m, dx=-2, dy=-18, dz=0\] — tunnel bottom/
  );
  assert.match(text, /- anc_3 \[landmark\]: north harbor$/m);
  assert.match(
    text,
    /Declared needs \(observed vs budget\): pick 1\/1 \[met\] \(deep ore\), pouches 4\/16 \[short 12\], ration 0\/5 \[short 5\]/
  );
});

test("stage and project anchors show distances only within comparable spaces", () => {
  const observed = {
    knownSpaces: ["atlas:surface", "atlas:the_cavern", "atlas:the_ridge"],
    currentSpace: "atlas:surface", currentPosition: [15, 64, -32],
  } as const;
  for (const [label, location, facts, tag] of [
    ["portal range", "transit_gate @15..16,64..65,-32", observed, " [~1m, dx=+1, dy=+1, dz=0]"],
    ["bare landmark", "portal (15,64,-32)", observed, " [~0m, dx=0, dy=0, dz=0]"],
    ["fixture", "beacon @15,64,-32", observed, " [~0m, dx=0, dy=0, dz=0]"],
    ["qualified fixture", "atlas:transit_gate @15,64,-32", observed, " [~0m, dx=0, dy=0, dz=0]"],
    ["catalog alias", "the_cavern @ 10, 64, -20", observed, " [space: the_cavern]"],
    ["qualified space", "atlas:the_cavern @ 10, 64, -20", observed, " [space: atlas:the_cavern]"],
    ["cross-space tuple", "the_lower (0,3,4)", { currentSpace: "atlas:upper", currentPosition: [0, 0, 0] }, " [space: the_lower]"],
    ["alias with unqualified observer", "atlas:the_UPPER @ 0,3,4", { currentSpace: " UPPER ", currentPosition: [0, 0, 0] }, " [~5m, dx=0, dy=+3, dz=+4]"],
    ["alias with matching namespace", "atlas:the_UPPER @ 0,3,4", { currentSpace: " ATLAS : upper ", currentPosition: [0, 0, 0] }, " [~5m, dx=0, dy=+3, dz=+4]"],
    ["alias with distinct namespace", "atlas:the_UPPER @ 0,3,4", { currentSpace: "survey:upper", currentPosition: [0, 0, 0] }, " [space: atlas:the_UPPER]"],
    ["local name follows the last colon", "group:atlas:the-upper @ 0,3,4", { currentSpace: "GROUP:ATLAS:upper", currentPosition: [0, 0, 0] }, " [~5m, dx=0, dy=+3, dz=+4]"],
    ["Unicode alias with empty namespace", "atlas:the_北2 @ 0,3,4", { currentSpace: " :北2 ", currentPosition: [0, 0, 0] }, " [~5m, dx=0, dy=+3, dz=+4]"],
    ["signed coordinates after space", "zone_2 -4,+3,0", { currentSpace: "ns:the-zone_2", currentPosition: [0, 0, 0] }, " [~5m, dx=-4, dy=+3, dz=0]"],
    ["short suffix keeps its prefix", "the_a @ 0,3,4", { currentSpace: "a", currentPosition: [0, 0, 0] }, " [space: the_a]"],
    ["unqualified signed coordinates", "+0,-3,+4", { currentSpace: "lower", currentPosition: [0, 0, 0] }, " [~5m, dx=0, dy=-3, dz=+4]"],
    ["same normalized space", "atlas:upper @ 0,3,4", { currentSpace: " UPPER ", currentPosition: [0, 0, 0] }, " [~5m, dx=0, dy=+3, dz=+4]"],
    ["distinct namespaces", "atlas:upper @ 0,3,4", { currentSpace: "survey:upper", currentPosition: [0, 0, 0] }, " [space: atlas:upper]"],
    ["different space", "atlas:upper @ 0,3,4", { currentSpace: "atlas:lower", currentPosition: [0, 0, 0] }, " [space: atlas:upper]"],
    ["different space without coordinates", '{"dimension":"lower"}', { currentSpace: "upper" }, " [space: lower]"],
    ["same space without coordinates", '{"space":"upper"}', { currentSpace: "upper", currentPosition: [0, 0, 0] }, ""],
    ["same space without position", "in upper (0,3,4)", { currentSpace: "upper" }, ""],
    ["undeclared observer space", "upper: 0,3,4", { currentPosition: [0, 6, 0] }, " [~5m, dx=0, dy=-3, dz=+4]"],
    ["unqualified coordinates", "coords: 0,3,4", { currentSpace: "upper", currentPosition: [0, 3, 4] }, " [~0m, dx=0, dy=0, dz=0]"],
    ["preposition before coordinates", "near 0,3,4", { currentSpace: "upper", currentPosition: [0, 0, 0] }, " [~5m, dx=0, dy=+3, dz=+4]"],
    ["negative-z delta stays signed", "upper @ 30,19,-45", { currentSpace: "upper", currentPosition: [30, 21, -52] }, " [~7m, dx=0, dy=-2, dz=+7]"],
    ["landmark", "north harbor", { currentSpace: "lower", currentPosition: [0, 0, 0] }, ""],
  ] as const) {
    const anchor = { id: "a1", label: "gate", location, note: "survey", createdAt: 1 };
    const stage = workspaceOf({ horizon: "stage", anchors: [anchor] });
    const parentProject = workspaceOf({ workspaceId: "ws_project", horizon: "project", anchors: [anchor] });
    const runtime = { parentProject, isMacroRetrospective: true, ...facts };
    const lines = renderWorkingContextOverview(stage, undefined, runtime).split("\n");
    const projectLine = `- Project anchors: a1 [gate] @ ${location}${tag} (survey)`;
    assert.ok(lines.includes(projectLine), label);
    assert.ok(lines.includes(`- a1 [gate]: ${location}${tag} — survey`), label);
    const merged = mergeNoActiveWorkspaceFocus({}, undefined, { parentProject, ...facts });
    assert.ok(merged.stateBody?.split("\n").includes(`- Project anchors: a1 [gate] @ ${location} (survey)`), label);
    assert.equal(merged.stateSummary?.split("\n").find(line => line.startsWith("Project anchors:")),
      tag ? `Project anchors: a1 (gate)${tag}` : undefined, label);
    const split = renderWorkingContextSplit(stage, undefined, runtime);
    assert.equal(split.activeFocus.split("\n").find(line => line.startsWith("Project anchors:")),
      tag ? `Project anchors: a1 (gate)${tag}` : undefined, label);
  }
});

test("perimeter facts enter focus during stage transitions and friction", () => {
  const fact = "Facility perimeter terrain fact: hall has 4 pit cols.";
  const base = { stateSummary: "Existing state." };
  assert.equal(mergeNoActiveWorkspaceFocus(base, undefined, { facilityPerimeterFact: " \n " }), base);
  const gap = mergeNoActiveWorkspaceFocus(base, undefined, { facilityPerimeterFact: `  ${fact}  ` });
  assert.equal(gap.stateSummary?.split("\n").at(-1), fact);
  const long = mergeNoActiveWorkspaceFocus(base, undefined, { facilityPerimeterFact: "x".repeat(400) });
  assert.equal(long.stateSummary?.split("\n").at(-1), `${"x".repeat(320)}...`);

  const cases: readonly [string, Partial<WorkingContext>, WorkspaceRuntimeFacts, boolean][] = [
    ["ordinary progress", {}, { runsSinceLastProgress: 99 }, false],
    ["completed checklist", { checklist: [{ id: "c", text: "Survey", status: "done", updatedAt: 1 }] }, {}, true],
    ["all remaining steps blocked", {
      checklist: [{ id: "c", text: "Survey", status: "blocked", updatedAt: 1 }],
    }, {}, true],
    ["some unblocked work", { checklist: [
      { id: "c", text: "Survey", status: "blocked", updatedAt: 1 },
      { id: "d", text: "Record", status: "pending", updatedAt: 1 },
    ] }, {}, false],
    ["active detour", { detour: { reason: "survey", startedAt: 1 } }, {}, true],
    ["stall threshold", {}, { runsSinceLastProgress: 100 }, true],
    ["previous stage stalled", {}, { stageWorkspaceId: "ws_previous", runsSinceLastProgress: 100 }, false],
    ["runtime visibility flag", {}, { showFacilityPerimeterInActiveStage: true }, true],
    ["project horizon", { horizon: "project" }, { showFacilityPerimeterInActiveStage: true }, false],
  ];
  for (const [label, overrides, facts, expected] of cases) {
    const { activeFocus, body } = renderWorkingContextSplit(workspaceOf({
      horizon: "stage",
      checklist: [{ id: "c", text: "Survey", status: "pending", updatedAt: 1 }],
      ...overrides,
    }), undefined, { facilityPerimeterFact: `  ${fact}  `, ...facts });
    assert.equal(activeFocus.split("\n").includes(fact), expected, label);
    assert.ok(!body?.includes(fact), label);
  }
});

test("cultivation facts enter focus in eligible open workspaces", () => {
  const fact = "Cultivated plot fact: 2 bare substrate cells at (1,0,2), (2,0,2).";
  const cases: readonly [string, Partial<WorkingContext>, WorkspaceRuntimeFacts, boolean][] = [
    ["active combat", {}, {}, false],
    ["active combat with nearby maintenance", {}, { showCultivatedPlotInActiveStage: true }, true],
    ["completed checklist", { checklist: [{ id: "c", text: "Patrol", status: "done", updatedAt: 1 }] }, {}, true],
    ["blocked checklist", { checklist: [{ id: "c", text: "Patrol", status: "blocked", updatedAt: 1 }] }, {}, true],
    ["active detour", { detour: { reason: "Survey", startedAt: 1 } }, {}, true],
    ["gathering", { goalKind: "gathering" }, {}, true],
    ["production", { goalKind: "production" }, {}, true],
    ["inferred gathering", { goalKind: undefined }, { inferredGoalKind: "gathering" }, true],
    ["active project", { horizon: "project" }, {}, true],
    ["suspended project", { horizon: "project", lifecycle: "suspended" }, {}, false],
    ["suspended stage", { lifecycle: "suspended" }, { showCultivatedPlotInActiveStage: true }, false],
  ];
  for (const [label, overrides, facts, expected] of cases) {
    const { activeFocus, body } = renderWorkingContextSplit(workspaceOf({
      horizon: "stage",
      goalKind: "combat",
      checklist: [{ id: "c", text: "Patrol", status: "pending", updatedAt: 1 }],
      ...overrides,
    }), undefined, { cultivatedPlotFact: `  ${fact}  `, ...facts });
    assert.equal(activeFocus.split("\n").includes(fact), expected, label);
    assert.ok(!body?.includes(fact), label);
  }
  const project = workspaceOf({ horizon: "project" });
  const exactLimit = "x".repeat(320);
  const exact = renderWorkingContextSplit(project, undefined, { cultivatedPlotFact: exactLimit });
  assert.ok(exact.activeFocus.split("\n").includes(exactLimit));
  const long = renderWorkingContextSplit(project, undefined, { cultivatedPlotFact: "x".repeat(400) });
  assert.ok(long.activeFocus.split("\n").includes(`${"x".repeat(317)}...`));
  const blank = renderWorkingContextSplit(project, undefined, { cultivatedPlotFact: "  \n  " });
  assert.deepEqual(blank, renderWorkingContextSplit(project));
});

test("the four newest same-space project anchors stay in the cached body across observer positions and spaces", () => {
  const locations = ["old", "workshop", "storage", "crossing", "ridge", "gateway", "trunk"];
  const parentProject = workspaceOf({
    workspaceId: "p", horizon: "project", goal: "Map the region", findings: [], constraints: [],
    anchors: locations.map((label, i) => ({ id: `a${i}`, label, location: `upper @ ${i},0,0`, createdAt: i })),
  });
  const stage = workspaceOf({ horizon: "stage" });
  const expected = "- Project anchors: a3 [crossing] @ upper @ 3,0,0; a4 [ridge] @ upper @ 4,0,0; a5 [gateway] @ upper @ 5,0,0; a6 [trunk] @ upper @ 6,0,0 (+3 more)";
  const reference = renderWorkingContextSplit(stage, undefined, { parentProject, isMacroRetrospective: true }).body;
  for (const [label, observer, tag] of [
    ["unknown position", {}, undefined],
    ["nearby", { currentPosition: [0, 0, 0], currentSpace: "upper" }, "a6 (trunk) [~6m, dx=+6, dy=0, dz=0]"],
    ["far away", { currentPosition: [206, 0, 0], currentSpace: "upper" }, "a6 (trunk) [~200m -X, dx=-200, dy=0, dz=0]"],
    ["different space", { currentSpace: "lower" }, "a6 (trunk) [space: upper]"],
    ["catalog excludes upper", { currentSpace: "lower", currentPosition: [0, 0, 0], knownSpaces: [] }, "a6 (trunk) [~6m, dx=+6, dy=0, dz=0]"],
  ] as const) {
    const facts = { parentProject, isMacroRetrospective: true, ...observer };
    const split = renderWorkingContextSplit(stage, undefined, facts);
    assert.equal(split.body, reference, label);
    assert.equal(split.body?.split("\n").find(line => line.startsWith("- Project anchors:")), expected, label);
    const gap = mergeNoActiveWorkspaceFocus({}, undefined, { parentProject, ...observer });
    assert.ok(gap.stateBody?.split("\n").includes(expected), label);
    for (const focus of [split.activeFocus, gap.stateSummary]) {
      const anchors = focus?.split("\n").find(line => line.startsWith("Project anchors:"));
      if (tag) assert.ok(anchors?.endsWith(tag), label);
      else assert.equal(anchors, undefined, label);
    }
  }
});

test("anchor distance tags include horizontal axis octant at >=16m and omit it below 16m", () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["near (<16m)", "10,0,10", " [~14m, dx=+10, dy=0, dz=+10]"],
    ["-Z octant", "0,0,-32", " [~32m -Z, dx=0, dy=0, dz=-32]"],
    ["+X/-Z octant", "24,0,-24", " [~34m +X/-Z, dx=+24, dy=0, dz=-24]"],
    ["+X octant", "156,2,-44", " [~162m +X, dx=+156, dy=+2, dz=-44]"],
    ["+X/+Z octant", "24,0,24", " [~34m +X/+Z, dx=+24, dy=0, dz=+24]"],
    ["+Z octant", "0,0,32", " [~32m +Z, dx=0, dy=0, dz=+32]"],
    ["-X/+Z octant", "-24,0,24", " [~34m -X/+Z, dx=-24, dy=0, dz=+24]"],
    ["-X octant", "-32,0,0", " [~32m -X, dx=-32, dy=0, dz=0]"],
    ["-X/-Z octant", "-24,0,-24", " [~34m -X/-Z, dx=-24, dy=0, dz=-24]"],
  ];
  for (const [label, location, expectedTag] of cases) {
    const stage = workspaceOf({
      horizon: "stage",
      anchors: [{ id: "a1", label: "frontier", location, createdAt: 1 }],
    });
    const overview = renderWorkingContextOverview(stage, undefined, { currentPosition: [0, 0, 0] });
    assert.ok(overview.includes(`- a1 [frontier]: ${location}${expectedTag}`), `${label}: ${overview}`);
  }
});

test("project anchor fields and later workspace lines retain the same budget across moves and space transitions", () => {
  const space = "chart:" + "u".repeat(80);
  const stage = workspaceOf({
    workspaceId: "stage", revision: 1, horizon: "stage", goal: "Survey", summary: "Retained summary",
    constraints: [{ id: "k", text: "Retained constraint", evidenceRefs: [] }], findings: [], pendingQueries: [], uncertainties: [],
    anchors: [{ id: "s", label: "Marker", location: JSON.stringify({ space }), note: "stage note", createdAt: 1 }],
  });
  const project = workspaceOf({
    workspaceId: "p", revision: 1, horizon: "project", goal: "Map", findings: [],
    anchors: [
      { id: "a", label: "North gate", location: "upper @ 0,3,4", note: "entry", createdAt: 1 },
      { id: "b", label: "Survey marker ".repeat(5), location: `${space} @ 1,2,3`, note: "Project note ".repeat(4), createdAt: 2 },
      { id: "c", label: "South gate", location: "(3, 4, 5)", createdAt: 3 },
    ],
  });
  for (const [maxOverviewChars, constraintNames, summaryFits] of [
    [450, [], false], [600, [], false], [750, ["One", "Two", "Three", "Four"], false],
    [900, ["One", "Two", "Three", "Four"], false], [1_200, ["One", "Two", "Three", "Four"], true],
  ] as const) {
    const parentProject = { ...project, constraints: constraintNames.map(text => ({ id: text, text, evidenceRefs: [] })) };
    const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars };
    const reference = renderWorkingContextOverview(stage, limits, { parentProject, isMacroRetrospective: true }).split("\n");
    const staticBody = renderWorkingContextSplit(stage, limits, { parentProject, isMacroRetrospective: true }).body;
    const anchorLine = reference.find(line => line.startsWith("- Project anchors:"));
    assert.ok(anchorLine, String(maxOverviewChars));
    assert.equal(reference.includes("Summary: Retained summary"), summaryFits, String(maxOverviewChars));
    for (const [label, observer] of [
      ["near", { currentSpace: "upper", currentPosition: [0, 0, 0] }],
      ["far", { currentSpace: "upper", currentPosition: [9_999_999, 64, 0] }],
      ["other space", { currentSpace: "lower", currentPosition: [0, 0, 0] }],
      ["space only", { currentSpace: "upper" }],
      ["catalog excludes long label", { knownSpaces: [], currentSpace: "upper", currentPosition: [2, 0, 1] }],
      ["catalog includes long label", { knownSpaces: [space], currentSpace: "lower" }],
    ] as const) {
      const runtime = { parentProject, isMacroRetrospective: true, ...observer };
      const overview = renderWorkingContextOverview(stage, limits, runtime);
      const lines = overview.split("\n");
      const context = `${maxOverviewChars} chars, ${label}`;
      const projectLine = lines.find(line => line.startsWith("- Project anchors:"));
      assert.equal(projectLine?.replace(/ \[(?:~[^\]]+|space: [^\]]+)\]/g, ""), anchorLine, context);
      assert.equal(renderWorkingContextSplit(stage, limits, runtime).body, staticBody, context);
      const laterLines = (rows: string[]) => rows.filter(line => !line.startsWith("- Project anchors:") && !line.startsWith("- s [Marker]:"));
      assert.deepEqual(laterLines(lines), laterLines(reference), context);
      assert.ok(overview.length <= maxOverviewChars, context);
    }
  }
});

test("a tight overview keeps the project anchor intact when its tag would overlap the truncation marker", () => {
  const stage = workspaceOf({ workspaceId: "ws_" + "s".repeat(60), horizon: "stage" });
  const space = "survey:orbital_north_observation_deck";
  const parentProject = workspaceOf({
    workspaceId: "p", horizon: "project", revision: 1, goal: "Map", constraints: [], findings: [],
    anchors: [{ id: "a1", label: "Gate", location: `${space} @ 1,2,3`, note: "Before the crossing", createdAt: 1 }],
  });
  const header = "Long-horizon project p (rev 1, open): Map\n- Project anchors: a1 [Gate] @ survey:orbital_north_observation_deck @ 1,2,3...";
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 278 };
  for (const currentSpace of [undefined, space, "lower"]) {
    const split = renderWorkingContextSplit(stage, limits, { parentProject, isMacroRetrospective: true, currentPosition: [0, 0, 0], currentSpace });
    assert.equal(split.body, header, currentSpace ?? "unknown space");
    assert.match(split.activeFocus, /workspace overview truncated/);
  }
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
      label: "remembered storage does not count as verified coverage",
      facts: { assetCounts: new Map([["part", 2]]), storageAssetCounts: new Map([["part", 3]]) },
      expected: "parts 2 carried + 3 remembered (unverified) / 5 [short 3 verified; 3 remembered] (reserve), spool 0/3 [short 3]",
    },
    {
      label: "carried alone meets the budget and remembered storage never reduces verified shortfall",
      facts: {
        assetCounts: new Map([["part", 5], ["spool", 1]]),
        storageAssetCounts: new Map([["part", 8], ["spool", 1]]),
      },
      expected: "parts 5 carried + 8 remembered (unverified) / 5 [met carried] (reserve), spool 1 carried + 1 remembered (unverified) / 3 [short 2 verified; 1 remembered]",
    },
  ];
  for (const { label, facts, expected } of cases) {
    const line = renderWorkingContextOverview(ws, undefined, facts)
      .split("\n").find((entry) => entry.startsWith("Declared needs"));
    assert.ok(line?.endsWith(expected), `${label}: ${line}`);
  }
});

test("project reserves report standing targets and distinguish carried, verified and remembered coverage", () => {
  const parentProject = workspaceOf({
    workspaceId: "ws_project", horizon: "project",
    needs: [{ resource: "parts", quantity: 5, note: "reserve" }],
  });
  const count = (n: number) => new Map([["part", n]]);
  const ambiguous = new Map([["a:part", 2], ["b:part", 4]]);
  for (const [label, facts, basis, item] of [
    ["target only", { placedAssetCounts: count(9) }, "budget only", "parts x5"],
    ["observed before reported", { assetCounts: count(5), reportedAssetCounts: count(2) },
      "observed vs budget", "parts 5 carried / 5 [met]"],
    ["verified balance", { reportedAssetCounts: count(2), verifiedStorageAssetCounts: count(3), storageAssetCounts: count(7) },
      "reported carried and verified storage and remembered storage vs budget", "parts 2 carried + 3 stored + 7 remembered (unverified) / 5 [covered with storage]"],
    ["remembered balance stays unverified", { assetCounts: count(1), storageAssetCounts: count(4) },
      "carried and remembered storage vs budget", "parts 1 carried + 4 remembered (unverified) / 5 [short 4 verified; 4 remembered]"],
    ["visible shortfall", { assetCounts: count(1), verifiedStorageAssetCounts: count(1) },
      "carried and verified storage vs budget", "parts 1 carried + 1 stored / 5 [short 3]"],
    ["ambiguous holdings", { assetCounts: ambiguous }, "observed vs budget", "parts unknown carried / 5 [unknown]"],
    ["storage covers target by itself", { verifiedStorageAssetCounts: count(5) },
      "verified storage vs budget", "parts unknown carried + 5 stored / 5 [covered with storage]"],
    ["remembered holdings without carried", { storageAssetCounts: count(1) },
      "remembered storage vs budget", "parts unknown carried + 1 remembered (unverified) / 5 [unknown]"],
  ] as const) {
    const expected = `- Project reserves (${basis}): ${item} (reserve)`;
    const runtime = { parentProject, ...facts };
    assert.ok(renderWorkingContextOverview(workspaceOf(), undefined, runtime).split("\n").includes(expected), label);
    const merged = mergeNoActiveWorkspaceFocus({}, undefined, runtime);
    assert.ok(merged.stateBody?.split("\n").includes("- Project reserves: parts x5 (reserve)"), label);
    assert.equal(merged.stateSummary?.split("\n").find(line => line.startsWith("Project reserves")),
      basis === "budget only" ? undefined : expected.slice(2), label);
  }
  const project = { ...parentProject, needs: ["a", "b", "c", "d", "e", "f", "g", "h"].map(resource => ({ resource, quantity: 1 })) };
  const header = mergeNoActiveWorkspaceFocus({}, undefined, { parentProject: project }).stateBody;
  assert.ok(header?.split("\n").includes("- Project reserves: a x1, b x1, c x1, d x1, e x1, f x1 (+2 more)"));

  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 180 };
  const stage = workspaceOf();
  const runtime = { parentProject, assetCounts: count(9), storageAssetCounts: count(8) };
  const overview = renderWorkingContextOverview(stage, limits, runtime);
  assert.ok(overview.includes("- Project reserves: parts x5 (reserve)..."), overview);
  assert.equal(renderWorkingContextSplit(stage, limits, runtime).body, renderWorkingContextSplit(stage, limits, { parentProject }).body);
});

test("project reserve and anchor updates preserve both cached bodies under a tight overview budget", () => {
  const stage = workspaceOf();
  const parentProject = workspaceOf({
    workspaceId: "project", horizon: "project", needs: [{ resource: "parts", quantity: 5, note: "reserve" }],
    anchors: [{ id: "gate", label: "Gate", location: "upper @ 0,3,4", createdAt: 1 }],
  });
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 650 };
  const body = renderWorkingContextSplit(stage, limits, { parentProject, isMacroRetrospective: true }).body;
  const mergedBody = mergeNoActiveWorkspaceFocus({}, limits, { parentProject }).stateBody;
  for (const [count, position, distance] of [[9, [0, 0, 0], "~5m, dx=0, dy=+3, dz=+4"], [10, [0, 3, 4], "~0m, dx=0, dy=0, dz=0"]] as const) {
    const runtime = { parentProject, isMacroRetrospective: true, assetCounts: new Map([["part", count]]), currentSpace: "upper", currentPosition: position };
    const split = renderWorkingContextSplit(stage, limits, runtime);
    const merged = mergeNoActiveWorkspaceFocus({}, limits, { parentProject, assetCounts: new Map([["part", count]]), currentSpace: "upper", currentPosition: position });
    assert.equal(split.body, body, String(count));
    assert.equal(merged.stateBody, mergedBody, String(count));
    const reserve = `Project reserves (observed vs budget): parts ${count} carried / 5 [met] (reserve)`;
    for (const focus of [split.activeFocus, merged.stateSummary]) {
      assert.ok(focus?.includes(`${reserve}\nProject anchors: gate [${distance}]`), focus);
    }
    const overview = renderWorkingContextOverview(stage, limits, runtime);
    assert.ok(overview.includes(reserve) && overview.includes(`[${distance}]`), overview);
    assert.ok(overview.includes("workspace overview truncated") && overview.length <= limits.maxOverviewChars, overview);
  }
});

test("partial carried quantities reconcile stage needs and project reserves as lower bounds", () => {
  const needs = [{ resource: "ingot", quantity: 5 }];
  const stage = workspaceOf({ horizon: "stage", needs });
  const parentProject = workspaceOf({ workspaceId: "ws_project", horizon: "project", needs });
  const partial = { partialAssetCounts: new Map([["ingot", 3]]) };
  for (const [label, facts, declared, reserves] of [
    ["observed below target", partial,
      "(partial observed vs budget): ingot >=3 carried (partial) / 5 [unknown]",
      "(partial observed vs budget): ingot >=3 carried (partial) / 5 [unknown]"],
    ["reported meets target", { partialAssetCounts: new Map([["ingot", 5]]), carriedOrigin: "reported" },
      "(partial reported vs budget): ingot >=5 carried (partial) / 5 [met]",
      "(partial reported vs budget): ingot >=5 carried (partial) / 5 [met]"],
    ["missing resource", { partialAssetCounts: new Map([["ore", 2]]) },
      "(partial observed vs budget): ingot unknown carried / 5 [unknown]",
      "(partial observed vs budget): ingot unknown carried / 5 [unknown]"],
    ["explicit zero", { partialAssetCounts: new Map([["ingot", 0]]) },
      "(partial observed vs budget): ingot unknown carried / 5 [unknown]",
      "(partial observed vs budget): ingot unknown carried / 5 [unknown]"],
    ["confirmed placement", { ...partial, placedAssetCounts: new Map([["ingot", 2]]) },
      "(partial carried and placed vs budget): ingot >=3 carried (partial) + 2 placed / 5 [met]",
      "(partial observed vs budget): ingot >=3 carried (partial) / 5 [unknown]"],
    ["verified storage", { ...partial, carriedOrigin: "reported", verifiedStorageAssetCounts: new Map([["ingot", 2]]) },
      "(partial reported carried and verified storage vs budget): ingot >=3 carried (partial) + 2 stored / 5 [covered with storage]",
      "(partial reported carried and verified storage vs budget): ingot >=3 carried (partial) + 2 stored / 5 [covered with storage]"],
    ["remembered storage stays unknown with partial carried", { ...partial, storageAssetCounts: new Map([["ingot", 2]]) },
      "(partial carried and remembered storage vs budget): ingot >=3 carried (partial) + 2 remembered (unverified) / 5 [unknown]",
      "(partial carried and remembered storage vs budget): ingot >=3 carried (partial) + 2 remembered (unverified) / 5 [unknown]"],
    ["storage with no matching stock", { ...partial, verifiedStorageAssetCounts: new Map([["ore", 4]]), storageAssetCounts: new Map([["ore", 2]]) },
      "(partial carried and verified storage and remembered storage vs budget): ingot >=3 carried (partial) / 5 [unknown]",
      "(partial carried and verified storage and remembered storage vs budget): ingot >=3 carried (partial) / 5 [unknown]"],
    ["carried meets target with other holdings", { partialAssetCounts: new Map([["ingot", 6]]), storageAssetCounts: new Map([["ingot", 1]]) },
      "(partial carried and remembered storage vs budget): ingot >=6 carried (partial) + 1 remembered (unverified) / 5 [met carried]",
      "(partial carried and remembered storage vs budget): ingot >=6 carried (partial) + 1 remembered (unverified) / 5 [met]"],
    ["complete report takes precedence", { ...partial, reportedAssetCounts: new Map([["ingot", 7]]) },
      "(reported vs budget): ingot 7/5 [met]", "(reported vs budget): ingot 7 carried / 5 [met]"],
  ] as const) {
    const { activeFocus, body } = renderWorkingContextSplit(stage, undefined, { ...facts, parentProject });
    const lines = activeFocus.split("\n");
    assert.equal(lines.find(line => line.startsWith("Declared needs")), `Declared needs ${declared}`, label);
    assert.equal(lines.find(line => line.startsWith("Project reserves")), `Project reserves ${reserves}`, label);
    assert.doesNotMatch(activeFocus, /carried shortfalls|\[short \d+\]/i, label);
    assert.doesNotMatch(body ?? "", /\(partial\)|\[unknown\]/, label);
  }
});

test("declared needs credit confirmed placements alongside carried inventory", () => {
  const workspace = workspaceOf({ needs: [{ resource: "tile", quantity: 10 }] });
  const carried = { assetCounts: new Map([["tile", 7]]) };
  const reported = { reportedAssetCounts: carried.assetCounts };
  const placed = (quantity: number) => new Map([["material:tile", quantity]]);
  const remembered = { storageAssetCounts: new Map([["tile", 1]]) };
  const legacy = "Declared needs (observed vs budget): tile 7/10 [short 3]";
  const legacyNote = "Observed carried shortfalls: tile short 3.";
  for (const [label, facts, expectedLine, shortfall] of [
    ["omitted placement", carried, legacy, legacyNote],
    ["zero placement", { ...carried, placedAssetCounts: placed(0) }, legacy, legacyNote],
    ["ambiguous material", { ...carried, placedAssetCounts: new Map([...placed(4), ["other:tile", 8]]) }, legacy, legacyNote],
    ["exact target", { ...carried, placedAssetCounts: placed(3) },
      "tile 7 carried + 3 placed / 10 [met]", undefined],
    ["above target", { ...carried, placedAssetCounts: placed(4) },
      "tile 7 carried + 4 placed / 10 [met]", undefined],
    ["one still needed", { ...reported, placedAssetCounts: placed(2) },
      "tile 7 carried + 2 placed / 10 [short 1]", "Reported carried shortfalls: tile short 1 (after 2 placed)."],
    ["remembered storage does not mark shortfall covered", { ...carried, ...remembered, placedAssetCounts: placed(2) },
      "tile 7 carried + 2 placed + 1 remembered (unverified) / 10 [short 1 verified; 1 remembered]", "Observed carried shortfalls: tile short 1 (after 2 placed)."],
    ["unknown carried amount", { placedAssetCounts: placed(4) },
      "tile unknown carried + 4 placed / 10 [unknown]", undefined],
  ] as const) {
    const overview = renderWorkingContextOverview(workspace, undefined, facts).split("\n");
    const line = overview.find((entry) => entry.startsWith("Declared needs"));
    assert.ok(line?.endsWith(expectedLine), `${label}: ${line}`);
    assert.equal(workspaceCarriedNeeds(workspace, facts)?.shortfallNote, shortfall, label);
    assert.equal(overview.find((entry) => entry.includes("carried shortfalls:")), shortfall, label);
  }
});

test("declared needs separate verified storage and placements from remembered coverage", () => {
  const stage = workspaceOf({ needs: [{ resource: "fiber", quantity: 8, note: "trial" }] });
  const count = (n: number) => new Map([["lab:fiber", n]]);
  for (const verifiedStorageAssetCounts of [undefined, new Map<string, number>()]) {
    for (const [facts, expectedStatus] of [
      [{ assetCounts: count(1), placedAssetCounts: count(3), storageAssetCounts: count(4) }, "short 4 verified; 4 remembered"],
      [{ placedAssetCounts: count(3), storageAssetCounts: count(5) }, "unknown"],
    ] as const) {
      const overview = renderWorkingContextOverview(stage, undefined, { ...facts, verifiedStorageAssetCounts });
      const line = overview.split("\n").find(entry => entry.startsWith("Declared needs"));
      assert.equal(line?.match(/ \[([^\]]+)\] \(trial\)/)?.[1], expectedStatus, line);
    }
  }
  const ambiguous = new Map([["a:fiber", 8], ["b:fiber", 6]]);
  for (const [label, facts, basis, item] of [
    ["met by carried only", { assetCounts: count(8), verifiedStorageAssetCounts: count(0) },
      "carried and verified storage", "8 carried / 8 [met]"],
    ["carried meets target with other stock", { reportedAssetCounts: count(8), verifiedStorageAssetCounts: count(1) },
      "reported carried and verified storage", "8 carried + 1 stored / 8 [met carried]"],
    ["placed covers the balance", { assetCounts: count(2), placedAssetCounts: count(6), verifiedStorageAssetCounts: count(3) },
      "carried and placed and verified storage", "2 carried + 6 placed + 3 stored / 8 [met]"],
    ["verified storage covers the balance", { assetCounts: count(2), placedAssetCounts: count(3), verifiedStorageAssetCounts: count(3) },
      "carried and placed and verified storage", "2 carried + 3 placed + 3 stored / 8 [covered with storage]"],
    ["remembered storage does not cover verified shortfall", { assetCounts: count(1), verifiedStorageAssetCounts: count(3), storageAssetCounts: count(4) },
      "carried and verified storage and remembered storage", "1 carried + 3 stored + 4 remembered (unverified) / 8 [short 4 verified; 4 remembered]"],
    ["combined shortfall excludes unverified remembered stock", { reportedAssetCounts: count(0), verifiedStorageAssetCounts: count(2), storageAssetCounts: count(1) },
      "reported carried and verified storage and remembered storage", "0 carried + 2 stored + 1 remembered (unverified) / 8 [short 6 verified; 1 remembered]"],
    ["two storage sources without inventory stay unknown", { verifiedStorageAssetCounts: count(3), storageAssetCounts: count(5) },
      "verified storage and remembered storage", "unknown carried + 3 stored + 5 remembered (unverified) / 8 [unknown]"],
    ["no evidence of inventory", { verifiedStorageAssetCounts: count(0) },
      "verified storage", "unknown carried + 0 stored / 8 [unknown]"],
    ["ambiguous stored quantity", { assetCounts: count(1), verifiedStorageAssetCounts: ambiguous },
      "carried and verified storage", "1 carried + unknown stored / 8 [unknown]"],
    ["ambiguous remembered quantity", { assetCounts: count(1), verifiedStorageAssetCounts: count(2), storageAssetCounts: ambiguous },
      "carried and verified storage and remembered storage", "1 carried + 2 stored + unknown remembered (unverified) / 8 [unknown]"],
  ] as const) {
    const line = renderWorkingContextOverview(stage, undefined, facts).split("\n").find(line => line.startsWith("Declared needs"));
    assert.equal(line, `Declared needs (${basis} vs budget): fiber ${item} (trial)`, label);
  }
});

test("shows stage duration when online time, tool-active runs or movement reaches its threshold", () => {
  const cases = [
    ["under both thresholds", { stageOnlineMs: 59_999, stageRuns: 1 }, undefined],
    ["two runs, sub-minute visit", { stageOnlineMs: 59_999, stageRuns: 2 }, "2 runs with tool activity"],
    ["only runs supplied", { stageRuns: 3 }, "3 runs with tool activity"],
    ["only time supplied", { stageOnlineMs: 60_000 }, "~1min online"],
    ["timed visit with zero runs omits 0-run phrase", { stageOnlineMs: 60_000, stageRuns: 0 }, "~1min online"],
    ["a timed visit with one run", { stageOnlineMs: 121_000, stageRuns: 1 }, "~2min online across 1 run with tool activity"],
    ["movement below both thresholds", { stageRuns: 2, stageMovementOnlineMs: 29_999, stageMovementExecutions: 2 }, "2 runs with tool activity"],
    ["movement time alone", { stageRuns: 2, stageMovementOnlineMs: 30_000 }, "2 runs with tool activity (~30sec movement)"],
    ["one measured movement", { stageOnlineMs: 120_000, stageMovementOnlineMs: 45_499, stageMovementExecutions: 1 },
      "~2min online (~45sec across 1 movement execution)"],
    ["movement minutes and executions", { stageOnlineMs: 180_000, stageRuns: 4, stageMovementOnlineMs: 90_000, stageMovementExecutions: 3 },
      "~3min online across 4 runs with tool activity (~2min across 3 movement executions)"],
    ["execution threshold alone", { stageRuns: 2, stageMovementExecutions: 3 }, "2 runs with tool activity (3 movement executions)"],
    ["movement alone", { stageMovementOnlineMs: 90_000, stageMovementExecutions: 3 }, "~2min across 3 movement executions"],
    ["movement duration without runs or executions", { stageMovementOnlineMs: 90_000 }, "~2min movement"],
    ["movement count alone", { stageMovementExecutions: 3 }, "3 movement executions"],
    ["short visit with sustained movement", { stageRuns: 1, stageOnlineMs: 45_000, stageMovementOnlineMs: 30_000, stageMovementExecutions: 1 },
      "~45sec online across 1 run with tool activity (~30sec across 1 movement execution)"],
    ["movement from a different visit", { stageWorkspaceId: "ws_previous", stageRuns: 2, stageMovementOnlineMs: 60_000 }, undefined],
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
    runsSinceLastProgress: 100, detourOnlineMs: 600_000,
  });
  assert.doesNotMatch(switched, /Stage duration fact:|Commitment fact:|Progress fact:|Detour age fact:/);
});

test("gathering reports movement once and retains the stage duration and commute distance", () => {
  const movement = { stageMovementOnlineMs: 480_000, stageMovementExecutions: 37 };
  const visit = { stageRuns: 9, stageOnlineMs: 720_000 };
  const duration = "~12min online across 9 runs with tool activity";
  const commute = "~8min across 37 movement executions";
  for (const [label, goalKind, facts, expectedDuration, expectedCommute] of [
    ["measured visit", "gathering", { ...visit, ...movement }, duration, commute],
    ["movement only", "gathering", movement, undefined, commute],
    ["short visit", "gathering", { stageOnlineMs: 45_000, stageMovementOnlineMs: 30_000, stageMovementExecutions: 1 },
      "~45sec online", "~30sec across 1 movement execution"],
    ["one run and movement", "gathering", { stageRuns: 1, ...movement }, "1 run with tool activity", commute],
    ["commute threshold", "gathering", { stageMovementOnlineMs: 10_000, stageMovementExecutions: 1 }, undefined, "~10sec across 1 movement execution"],
    ["below commute time", "gathering", { ...visit, stageMovementOnlineMs: 9_999, stageMovementExecutions: 3 },
      `${duration} (3 movement executions)`, undefined],
    ["no measured executions", "gathering", { ...visit, stageMovementOnlineMs: 480_000 }, `${duration} (~8min movement)`, undefined],
    ["exploration", "exploration", { ...visit, ...movement }, `${duration} (${commute})`, undefined],
  ] as const) {
    const stage = workspaceOf({ horizon: "stage", goalKind });
    const runtime = { ...facts, stageRouteFacts: { cumulativePathM: 80, netDisplacementM: 12, maxFrontierRadiusM: 19, revisitedSectors: 2 } };
    const expected = [
      expectedDuration && `Stage duration fact: ${expectedDuration} in this workspace.`,
      expectedCommute && `Gathering commute fact: ${expectedCommute} in this stage (~80m travelled, furthest site ~19m from start).`,
    ].filter(Boolean);
    for (const view of [renderWorkingContextSplit(stage, undefined, runtime).activeFocus, renderWorkingContextOverview(stage, undefined, runtime)]) {
      assert.deepEqual(view.split("\n").filter(line => /^(?:Stage duration|Gathering commute) fact:/.test(line)), expected, label);
    }
  }
});

test("stage ledger selection uses the declared goal kind, then inference, then declared needs", () => {
  const needs = [{ resource: "fiber", quantity: 4 }];
  for (const [label, workspace, facts, expected] of [
    ["project has no stage ledger", { horizon: "project", goalKind: "exploration", needs }, { inferredGoalKind: "gathering" }, undefined],
    ["declared goal", { goalKind: "general", needs }, { inferredGoalKind: "exploration" }, "general"],
    ["inferred goal", { needs }, { inferredGoalKind: "exploration" }, "exploration"],
    ["inference from a previous stage", { workspaceId: "ws_new" }, { stageWorkspaceId: "ws_previous", inferredGoalKind: "gathering" }, undefined],
    ["legacy stage with needs", { needs }, undefined, "gathering"],
    ["legacy stage without needs", {}, undefined, undefined],
  ] as const) {
    assert.equal(resolveEffectiveGoalKind(workspaceOf(workspace), facts), expected, label);
  }
});

test("only the open stage's relevant route, drain and resupply facts enter its focus", () => {
  const needs = [{ resource: "fiber", quantity: 10 }];
  const facts = {
    stageWorkspaceId: "ws_1",
    stageMovementExecutions: 2,
    stageMovementOnlineMs: 60_000,
    stageRouteFacts: { cumulativePathM: 82.3, netDisplacementM: 24.8, maxFrontierRadiusM: 41.2,
      furthestPosition: [30.1, 5.9, -21.1], revisitedSectors: 3 },
    explorationDrainRates: [
      { resource: "fiber", kind: "count", consumed: 6, onlineWindowMs: 900_000, remainingCarried: 9 },
      { resource: "probe", kind: "durability", consumed: 15, onlineWindowMs: 900_000, remainingCarried: 45, maxDurability: 100 },
    ],
    sessionBurnRates: [
      { resource: "fiber", kind: "count", consumed: 4, onlineWindowMs: 1_200_000, remainingCarried: 3, storedVerified: 5, storedRemembered: 2 },
      { resource: "probe", kind: "durability", consumed: 12, onlineWindowMs: 1_200_000, remainingCarried: 45, maxDurability: 100 },
    ],
    recurringResupplyFacts: [{ resource: "fiber", stageCount: 2, quantities: [6, 10] }],
  } as const;
  const finished: WorkingContext["checklist"] = [{ id: "c", text: "Record route", status: "done", updatedAt: 1 }];
  const exploration = [
    "Exploration route fact: ~82m cumulative travel vs ~25m net from stage start, max reach ~41m @(30,6,-21); 3 coarse 16m sectors revisited.",
    "Exploration drain fact: fiber -6 (~4/10min, 9 left (~23min at current drain)); probe -15 dur (~10 dur/10min, 45/100 dur left (~45min at current drain)).",
  ];
  const commute = "Gathering commute fact: ~1min across 2 movement executions in this stage (~82m travelled, furthest site ~41m from start).";
  const burn = "Gathering burn-rate fact (session-wide): fiber -4 over ~20min online (~2/10min, stock: 3 carried + 5 stored + 2 remembered); probe -12 dur over ~20min online (~6 dur/10min, stock: 45/100 dur carried).";
  const resupply = "Recurring resupply fact: fiber declared in needs across 2 recent stages (targets: 6, 10).";
  const ledger = /^(?:Exploration route|Exploration drain|Gathering commute|Gathering burn-rate|Recent consumption) fact(?:\s+\([^)]+\))?:/;
  const macroLedger = /^Recurring resupply fact:/;
  for (const [label, stage, tracker, expected, expectedMacro] of [
    ["exploration overrides needs", { goalKind: "exploration", needs }, { inferredGoalKind: "gathering" }, exploration, []],
    ["inferred exploration", {}, { inferredGoalKind: "exploration" }, exploration, []],
    ["gathering", { goalKind: "gathering" }, {}, [commute, burn], [resupply]],
    ["legacy needs", { needs }, {}, [commute, burn], [resupply]],
    ["construction", { goalKind: "construction" }, {}, [], []],
    ["combat", { goalKind: "combat" }, {}, [], []],
    ["production", { goalKind: "production" }, {}, [], [resupply]],
    ["general overrides inference", { goalKind: "general" }, { inferredGoalKind: "exploration" }, [], []],
    ["unclassified stage", {}, {}, [], []],
    ["unclassified after gathering", {}, { stageWorkspaceId: "ws_previous", inferredGoalKind: "gathering" }, [], []],
    ["completed exploration checklist", { goalKind: "exploration", checklist: finished }, {}, exploration, []],
    ["explicit preparation needs", { goalKind: "construction", needs }, {}, [], []],
    ["closed", { goalKind: "exploration", lifecycle: "closed" }, {}, [], []],
    ["suspended", { goalKind: "gathering", lifecycle: "suspended", needs }, {}, [], []],
    ["project reserves", { horizon: "project", needs }, {}, [], []],
    ["exploration after a stage switch", { goalKind: "exploration" }, { stageWorkspaceId: "ws_previous" }, [], []],
    ["session burn spans stages", { goalKind: "gathering" }, { stageWorkspaceId: "ws_previous" }, [burn], [resupply]],
  ] as const) {
    const workspace = workspaceOf({ horizon: "stage", ...stage });
    const { activeFocus, body } = renderWorkingContextSplit(workspace, undefined, { ...facts, ...tracker });
    assert.deepEqual(activeFocus.split("\n").filter(line => ledger.test(line)), expected, label);
    assert.ok(!body?.split("\n").some(line => ledger.test(line)), label);
    assert.deepEqual(body?.split("\n").filter(line => macroLedger.test(line)) ?? [], expectedMacro, label);
    assert.ok(!activeFocus.split("\n").some(line => macroLedger.test(line)), label);
    const header = body?.split("\n")[0] ?? "";
    if (workspace.goalKind) assert.ok(header.endsWith(`, ${workspace.horizon}, ${workspace.goalKind})`), label);
    else assert.ok(header.endsWith(`, ${workspace.horizon})`), label);
  }
});

test("cross-stage route, frontier, and time evidence appear only in eligible workspace focus", () => {
  const prior = {
    space: "cavern", cumulativePathM: 32, netDisplacementM: 8, maxFrontierRadiusM: 10, revisitedSectors: 0,
  };
  const stagnation = { space: "surface", zeroNewSectorStages: 2, cumulativeKnownPathM: 79.6, totalVisitedSectors: 7 };
  const mix = { resupplyStages: 2, resupplyOnlineMs: 120_000, explorationStages: 1, explorationOnlineMs: 29_000, windowStages: 4 };
  const history = {
    stageWorkspaceId: "ws_1",
    priorStageSpaceRoutes: [prior, { ...prior, space: "ridge", cumulativePathM: 40 }],
    spaceFrontierStagnation: stagnation,
    recentStageMixFact: mix,
  };
  const route = "Prior-space stage route (cavern): ~32m cumulative travel vs ~8m net from stage start, max reach ~10m.";
  const frontier = "Space frontier fact (surface): 0 new 16m sectors across the last 2 stages (~80m travelled within 7 already-visited sectors).";
  const time = "Recent stage time fact: ~2min online across 2 gathering/production stages vs ~0min across 1 exploration stage in the last 4 closed stages.";
  const crossStage = /^(?:Prior-space stage route|Space frontier fact)/;
  for (const [label, workspace, overrides, expected, expectedMacro] of [
    ["exploration", { goalKind: "exploration" }, {}, [route, frontier], [time]],
    ["gathering", { goalKind: "gathering" }, {}, [frontier], [time]],
    ["production", { goalKind: "production" }, {}, [frontier], [time]],
    ["general", { goalKind: "general" }, {}, [], []],
    ["closed", { goalKind: "exploration", lifecycle: "closed" }, {}, [], []],
    ["project", { horizon: "project", goalKind: "exploration" }, {}, [], []],
    ["different stage keeps session time only", { goalKind: "exploration" }, { stageWorkspaceId: "ws_previous" }, [], [time]],
    ["route and frontier below thresholds", { goalKind: "exploration" }, {
      priorStageSpaceRoutes: [{ ...prior, cumulativePathM: 31.9 }],
      spaceFrontierStagnation: { ...stagnation, zeroNewSectorStages: 1 },
    }, [], [time]],
    ["first qualifying route", { goalKind: "exploration" }, { priorStageSpaceRoutes: [{ ...prior, space: "ridge", cumulativePathM: 10 }, prior] }, [route, frontier], [time]],
    ["too few resupply stages", { goalKind: "production" }, { recentStageMixFact: { ...mix, resupplyStages: 1 } }, [frontier], []],
    ["too little online time", { goalKind: "production" }, { recentStageMixFact: { ...mix, resupplyOnlineMs: 119_999 } }, [frontier], []],
    ["plural exploration stages and rounded minutes", { goalKind: "exploration" }, {
      recentStageMixFact: { ...mix, resupplyOnlineMs: 159_000, explorationStages: 2, explorationOnlineMs: 91_000, windowStages: 6 },
    }, [route, frontier], ["Recent stage time fact: ~3min online across 2 gathering/production stages vs ~2min across 2 exploration stages in the last 6 closed stages."]],
  ] as const) {
    const stage = workspaceOf({ horizon: "stage", ...workspace });
    const { activeFocus, body } = renderWorkingContextSplit(stage, undefined, { ...history, ...overrides });
    assert.deepEqual(activeFocus.split("\n").filter(line => crossStage.test(line)), expected, label);
    assert.ok(!activeFocus.includes("Recent stage time fact:"), label);
    assert.deepEqual(body?.split("\n").filter(line => line.startsWith("Recent stage time fact:")) ?? [], expectedMacro, label);
  }
});

test("renders rework and durable depletion as observation-only facts in the applicable focus views", () => {
  const durableDepletionFacts = [
    { resource: "gauge", depletedCount: 4, replacedCount: 2, unitMaxDurability: 80, onlineWindowMs: 156_000 },
    { resource: "probe", depletedCount: 3, replacedCount: 0, unitMaxDurability: 50, onlineWindowMs: 30_000 },
    { resource: "seal", depletedCount: 2, replacedCount: 1, onlineWindowMs: 60_000 },
    { resource: "cell", depletedCount: 2, replacedCount: 0, onlineWindowMs: 40_000 },
    { resource: "spool", depletedCount: 1, replacedCount: 1, onlineWindowMs: 40_000 },
  ];
  const durable = "Durable depletion fact: gauge depleted 4x (replaced 2x, unit capacity 80 dur) over ~3min online; " +
    "probe depleted 3x (unit capacity 50 dur) over ~30sec online; seal depleted 2x (replaced 1x) over ~1min online; cell depleted 2x over ~40sec online.";
  const two = "Project rework fact: 2 recent gathering/production stages (~3min online) completed with 0 parent project milestones advanced.";
  const three = "Project rework fact: 3 recent gathering/production stages (~3min online) completed with 0 parent project milestones advanced.";
  const selectFacts = (text: string) => text.split("\n").filter(line => /^(?:Project rework|Durable depletion) fact:/.test(line));
  // Split layout anchors eligible macro facts in the cached body even when a mature progressing
  // stage would have compacted the same hint out of the volatile focus.
  for (const [label, kind, stageRuns, count, complete, expected] of [
    ["early gathering", "gathering", 1, 2, false, [two, durable]],
    ["mature production", "production", 6, 2, false, [two, durable]],
    ["mature gathering", "gathering", 6, 3, false, [three, durable]],
    ["early exploration", "exploration", 5, 2, false, [two]],
    ["mature exploration", "exploration", 6, 2, false, [two]],
    ["mature exploration with three completions", "exploration", 6, 3, false, [three]],
    ["active other kind", "construction", 1, 3, false, []],
    ["completed other kind", "construction", 20, 2, true, [two, durable]],
    ["completed gathering", "gathering", 20, 2, true, [two, durable]],
    ["completed exploration", "exploration", 20, 3, true, [three, durable]],
  ] as const) {
    const stage = workspaceOf({ horizon: "stage", goalKind: kind,
      checklist: [{ id: "c", text: "Measure", status: complete ? "done" : "active", updatedAt: 1 }] });
    const facts = { stageRuns, durableDepletionFacts, projectReworkFact: { resupplyStagesSinceParentMilestone: count, resupplyOnlineMs: 159_000 } };
    const { activeFocus, body } = renderWorkingContextSplit(stage, undefined, facts);
    const expectedBody = expected.filter(line => line.startsWith("Project rework fact:"));
    const expectedFocus = expected.filter(line => line.startsWith("Durable depletion fact:"));
    assert.deepEqual(selectFacts(body ?? ""), expectedBody, label);
    assert.deepEqual(selectFacts(activeFocus), expectedFocus, label);
    assert.doesNotMatch(selectFacts([body ?? "", activeFocus].join("\n")).join(" "), /\b(?:should|must|use|craft|upgrade|tier|recipe|instead|recommend)\b/i, label);
    for (const overrides of [{ horizon: "project" }, { lifecycle: "suspended" }, { lifecycle: "closed" }] as const) {
      assert.deepEqual(selectFacts(renderWorkingContextOverview({ ...stage, ...overrides }, undefined, facts)), [], label);
    }
  }
  const base = { stateBody: "Caller body", stateSummary: "Caller focus" };
  const projectReworkFact = { resupplyStagesSinceParentMilestone: 2, resupplyOnlineMs: 159_000 };
  for (const [facts, expected] of [
    [{ projectReworkFact }, [two]], [{ durableDepletionFacts }, [durable]],
    [{ projectReworkFact, durableDepletionFacts }, [two, durable]],
    [{ projectReworkFact, openAgendas: [], openAgendaCount: 0 }, [two]],
    [{ projectReworkFact: { ...projectReworkFact, resupplyOnlineMs: 119_999 } }, []],
    [{ projectReworkFact: { ...projectReworkFact, resupplyStagesSinceParentMilestone: 1 } }, []],
    [{ durableDepletionFacts: [{ ...durableDepletionFacts[0], depletedCount: 1, replacedCount: 0 }] }, []],
  ] as const) {
    const gap = mergeNoActiveWorkspaceFocus(base, undefined, facts);
    assert.deepEqual(selectFacts(gap.stateSummary!), expected);
    assert.ok(gap.stateSummary!.startsWith("Caller focus"));
    assert.equal(gap.stateBody, base.stateBody);
    if (!expected.length) assert.equal(gap, base);
  }
  const scoped = { ...projectReworkFact, parent: { workspaceId: "project", completedMilestones: 0 } };
  for (const [label, parentId, headerId, status, visible] of [
    ["same baseline", "project", "project", "pending", true],
    ["newer milestone", "project", "project", "done", false],
    ["different project header", "project", "other", "pending", false],
    ["different stage parent", "other", "project", "pending", false],
  ] as const) {
    const parentProject = workspaceOf({ workspaceId: headerId, horizon: "project",
      milestones: [{ id: "m", title: "Verify", status, updatedAt: 1 }] });
    const stage = workspaceOf({ horizon: "stage", goalKind: "gathering", parentWorkspaceId: parentId });
    assert.deepEqual(selectFacts(renderWorkingContextSplit(stage, undefined, { parentProject, projectReworkFact: scoped }).body ?? ""),
      visible ? [two] : [], label);
  }
  const longId = "x".repeat(100);
  const bounded = mergeNoActiveWorkspaceFocus({}, undefined, { durableDepletionFacts: [
    { resource: longId, depletedCount: 2, replacedCount: 0, onlineWindowMs: 0 },
  ] });
  assert.match(bounded.stateSummary!, /^Durable depletion fact: x+\.\.\. depleted 2x over ~0sec online\.$/);
  assert.ok(!bounded.stateSummary!.includes(longId));

  // Surface rework & depletion facts during macro_retrospective (any goalKind/project) and low-durability gear states.
  const lowGear = new Map([["chestplate", { remaining: 18, maximum: 240, stacks: 1 }]]);
  const intactGear = new Map([["chestplate", { remaining: 200, maximum: 240, stacks: 1 }]]);
  const combatStage = workspaceOf({
    horizon: "stage",
    goalKind: "combat",
    parentWorkspaceId: "project",
    checklist: [{ id: "c", text: "Engage", status: "active", updatedAt: 1 }],
  });
  for (const [label, ws, extraFacts, expected] of [
    ["combat with intact gear stays quiet", combatStage, { carriedDurability: intactGear }, []],
    ["combat with low-durability gear surfaces depletion immediately", combatStage, { carriedDurability: lowGear }, [durable]],
    ["mature combat during macro_retrospective surfaces both rework and depletion", combatStage, { stageRuns: 10, isMacroRetrospective: true }, [two, durable]],
    ["open project during macro_retrospective surfaces both matching rework and depletion",
      workspaceOf({ workspaceId: "project", horizon: "project" }), { isMacroRetrospective: true }, [two, durable]],
    ["open project during macro_retrospective suppresses mismatched rework parent",
      workspaceOf({ workspaceId: "other_project", horizon: "project" }), { isMacroRetrospective: true }, [durable]],
    ["closed stage during macro_retrospective stays quiet",
      { ...combatStage, lifecycle: "closed" as const }, { isMacroRetrospective: true }, []],
  ] as const) {
    const view = renderWorkingContextSplit(ws, undefined, {
      projectReworkFact: scoped,
      durableDepletionFacts,
      ...extraFacts,
    });
    const expectedBody = expected.filter(line => line.startsWith("Project rework fact:"));
    const expectedFocus = expected.filter(line => line.startsWith("Durable depletion fact:"));
    assert.deepEqual(selectFacts(view.body ?? ""), expectedBody, label);
    assert.deepEqual(selectFacts(view.activeFocus), expectedFocus, label);
    assert.doesNotMatch(selectFacts([view.body ?? "", view.activeFocus].join("\n")).join(" "), /\b(?:should|must|use|craft|upgrade|tier|recipe|instead|recommend)\b/i, label);
  }
});

test("mature progressing exploration stages compact orientation while retaining live focus facts", () => {
  const route = { cumulativePathM: 40, netDisplacementM: 8, maxFrontierRadiusM: 10, revisitedSectors: 0 };
  const facts = {
    stageWorkspaceId: "ws_1",
    stageOnlineMs: 120_000,
    stageRouteFacts: route,
    priorStageSpaceRoutes: [{ ...route, space: "valley" }],
    spaceFrontierStagnation: { space: "ridge", zeroNewSectorStages: 2, cumulativeKnownPathM: 80, totalVisitedSectors: 7 },
    recentStageMixFact: { resupplyStages: 2, resupplyOnlineMs: 120_000, explorationStages: 1, explorationOnlineMs: 60_000, windowStages: 4 },
    assetCounts: new Map([["fiber", 3], ["probe", 1], ["gauge", 1]]),
    carriedDurability: new Map([
      ["probe", { remaining: 40, maximum: 50, stacks: 1 }],
      ["gauge", { remaining: 5, maximum: 50, stacks: 1 }],
    ]),
  };
  const orientation = ["Prior-space stage route (valley):", "intact gear probe 40/50"];
  const needsHint = "For supply targets, needs can record each resource and quantity.";
  for (const [label, stageRuns, runsSinceLastProgress, status, detour, showOrientation, showNeedsHint, showHeader] of [
    ["unknown stage age", undefined, 2, "active", undefined, true, true, true],
    ["five runs", 5, 2, "active", undefined, true, true, true],
    ["six runs", 6, 2, "active", undefined, false, false, false],
    ["fifty runs", 50, 2, "active", undefined, false, false, false],
    ["five runs without progress", 20, 5, "active", undefined, false, false, false],
    ["stalled at six runs without progress", 20, 6, "active", undefined, true, true, false],
    ["active detour", 20, 2, "active", { reason: "Inspect another route", startedAt: 1 }, true, true, true],
    ["all blocked", 20, 2, "blocked", undefined, true, true, false],
    ["checklist complete", 20, 2, "done", undefined, true, false, false],
  ] as const) {
    const stage = workspaceOf({
      horizon: "stage", goalKind: "exploration", detour,
      checklist: [{ id: "survey", text: "Survey the ridge", status, updatedAt: 1 }],
    });
    const { activeFocus, body } = renderWorkingContextSplit(stage, undefined, { ...facts, stageRuns, runsSinceLastProgress });
    for (const fragment of orientation) {
      assert.equal(activeFocus.includes(fragment), showOrientation, `${label}: ${fragment}`);
    }
    assert.equal(activeFocus.includes(needsHint), showNeedsHint, `${label}: empty needs hint`);
    assert.equal(activeFocus.includes("Current focus item: [>] survey: Survey the ridge"), showHeader, `${label}: focus header`);
    assert.equal(activeFocus.includes("- [>] survey: Survey the ridge"), status === "active", `${label}: active checklist row`);
    for (const fragment of [
      "Stage duration fact: ~2min online", "Exploration route fact: ~40m cumulative travel",
      "Space frontier fact (ridge): 0 new 16m sectors", "Carried supplies & gear fact (observed): stacks fiber x3; low gear gauge 5/50",
    ]) {
      assert.ok(activeFocus.includes(fragment), `${label}: ${fragment}`);
    }
    assert.ok(body?.includes("Recent stage time fact:"), `${label}: stage time anchored in body`);
    assert.ok(!activeFocus.includes("Recent stage time fact:"), `${label}: stage time left the focus`);
  }

  const stage = workspaceOf({
    horizon: "stage", goalKind: "exploration",
    checklist: [{ id: "survey", text: "Survey the ridge", status: "active", updatedAt: 1 }],
  });
  const tightLimits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 850 };
  const early = renderWorkingContextSplit(stage, tightLimits, { ...facts, stageRuns: 5, runsSinceLastProgress: 2 });
  const mature = renderWorkingContextSplit(stage, tightLimits, { ...facts, stageRuns: 6, runsSinceLastProgress: 2 });
  assert.match(early.activeFocus, /workspace overview truncated/, "tight limit clips the full overview");
  assert.equal(mature.body, early.body, "tight limit preserves the cached body across compaction");
});

test("resupply stages compact cross-stage facts and duplicate focus while progressing", () => {
  const facts = {
    spaceFrontierStagnation: { space: "ridge", zeroNewSectorStages: 2, cumulativeKnownPathM: 80, totalVisitedSectors: 7 },
    recurringResupplyFacts: [{ resource: "fiber", stageCount: 2, quantities: [6, 10] }],
  };
  const frontier = "Space frontier fact (ridge): 0 new 16m sectors across the last 2 stages (~80m travelled within 7 already-visited sectors).";
  const recurring = "Recurring resupply fact: fiber declared in needs across 2 recent stages (targets: 6, 10).";
  const stockText = "Count supplies in the marked crates beside the northern cache before the next resupply run.";
  const focusHeader = `Current focus item: [>] stock: ${stockText}`;
  for (const goalKind of ["gathering", "production"] as const) {
    const stage = workspaceOf({
      horizon: "stage", goalKind, taskRef: "stock",
      checklist: [{ id: "stock", text: stockText, status: "active", updatedAt: 1 }],
    });
    for (const [label, stageRuns, runsSinceLastProgress, status, detour, showOrientation, showHeader] of [
      ["unknown stage age", undefined, 5, "active", undefined, true, true],
      ["five runs", 5, 5, "active", undefined, true, true],
      ["six runs", 6, 5, "active", undefined, false, false],
      ["six runs without progress", 6, 6, "active", undefined, true, false],
      ["active detour", 6, 5, "active", { reason: "Check another site", startedAt: 1 }, true, true],
      ["all blocked", 6, 5, "blocked", undefined, true, false],
      ["checklist complete", 6, 5, "done", undefined, true, false],
    ] as const) {
      const { activeFocus, body } = renderWorkingContextSplit({
        ...stage, detour,
        checklist: [{ id: "stock", text: stockText, status, updatedAt: 1 }],
      }, undefined, { ...facts, stageRuns, runsSinceLastProgress });
      const lines = activeFocus.split("\n");
      const caseLabel = `${goalKind}, ${label}`;
      assert.equal(lines.includes(frontier), showOrientation, `${caseLabel}: frontier`);
      assert.ok(body?.includes(recurring), `${caseLabel}: resupply anchored in body`);
      assert.ok(!activeFocus.includes(recurring), `${caseLabel}: resupply left the focus`);
      assert.equal(lines.includes(focusHeader), showHeader, `${caseLabel}: focus header`);
      assert.equal(lines.includes(`- [>] stock: ${stockText}`), status === "active", `${caseLabel}: active checklist row`);
    }

    const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 670 };
    const early = renderWorkingContextSplit(stage, limits, { ...facts, stageRuns: 5, runsSinceLastProgress: 5 });
    const mature = renderWorkingContextSplit(stage, limits, { ...facts, stageRuns: 6, runsSinceLastProgress: 5 });
    assert.match(early.activeFocus, /workspace overview truncated/, goalKind);
    assert.ok(early.body?.includes("Self-imposed guardrails (editable via removeConstraintIds):"), goalKind);
    assert.equal(mature.body, early.body, goalKind);
    assert.ok(mature.activeFocus.includes(`- [>] stock: ${stockText}`), `${goalKind}: keeps active row at 670`);
    assert.ok(!mature.activeFocus.includes(focusHeader), `${goalKind}: omits duplicate focus header at 670`);

    const checklistClippedLimits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 375 };
    const earlyClipped = renderWorkingContextSplit(stage, checklistClippedLimits, { ...facts, stageRuns: 5, runsSinceLastProgress: 5 });
    for (const runsSinceLastProgress of [5, 6, 100]) {
      const label = `${goalKind}, ${runsSinceLastProgress} runs since progress at 375 characters`;
      const clipped = renderWorkingContextSplit(stage, checklistClippedLimits, { ...facts, stageRuns: 6, runsSinceLastProgress });
      assert.ok(!clipped.activeFocus.includes(`- [>] stock: ${stockText}`), label);
      assert.ok(clipped.activeFocus.split("\n").includes(focusHeader), label);
      assert.ok(clipped.activeFocus.length <= checklistClippedLimits.maxOverviewChars, label);
      assert.equal(clipped.body, earlyClipped.body, label);
    }
  }
});

test("mature exploration focus distinguishes hidden intact gear from empty carried inventory", () => {
  const stage = workspaceOf({ horizon: "stage", goalKind: "exploration" });
  for (const [label, inventory, expected] of [
    ["intact gear only", {
      assetCounts: new Map([["probe", 1]]),
      carriedDurability: new Map([["probe", { remaining: 40, maximum: 50, stacks: 1 }]]),
    }, undefined],
    ["observed empty inventory", { assetCounts: new Map<string, number>() },
      "Carried supplies & gear fact (observed): 0 carried items."],
    ["partial inventory with no visible items", { partialAssetCounts: new Map([["probe", 0]]) }, undefined],
  ] as const) {
    const { activeFocus } = renderWorkingContextSplit(stage, undefined, { stageRuns: 20, runsSinceLastProgress: 2, ...inventory });
    assert.equal(activeFocus.split("\n").find(line => line.startsWith("Carried supplies & gear fact")), expected, label);
  }
});

test("stage routes and rates respect measurement thresholds, missing stock, and the four-resource limit", () => {
  const rates = [
    { resource: "partial", kind: "count", consumed: 1, onlineWindowMs: 0 },
    { resource: "idle", kind: "count", consumed: 0, onlineWindowMs: 60_000 },
    { resource: "fiber", kind: "count", consumed: 1, onlineWindowMs: 90_000, remainingCarried: 0 },
    { resource: "meter", kind: "durability", consumed: 1, onlineWindowMs: 60_000 },
    { resource: "probe", kind: "durability", consumed: 3, onlineWindowMs: 120_000, remainingCarried: 6 },
    { resource: "resin", kind: "count", consumed: 2, onlineWindowMs: 600_000, storedRemembered: 3 },
    { resource: "extra", kind: "count", consumed: 4, onlineWindowMs: 600_000 },
  ] as const;
  for (const [goalKind, expected] of [
    ["exploration", "Exploration drain fact: fiber -1 (~6.7/10min, 0 left); meter -1 dur (~10 dur/10min); probe -3 dur (~15 dur/10min, 6 left (~4min at current drain)); resin -2 (~2/10min)."],
    ["gathering", "Gathering burn-rate fact (session-wide): fiber -1 over ~2min online (~6.7/10min, stock: 0 carried); meter -1 dur over ~1min online (~10 dur/10min); probe -3 dur over ~2min online (~15 dur/10min, stock: 6 dur carried); resin -2 over ~10min online (~2/10min, stock: unknown carried + 3 remembered)."],
  ] as const) {
    const view = renderWorkingContextSplit(workspaceOf({ goalKind }), undefined, { explorationDrainRates: rates, sessionBurnRates: rates });
    const line = view.activeFocus.split("\n").find(entry => /(?:drain|burn-rate) fact(?:\s+\([^)]+\))?:/.test(entry)) ?? "";
    assert.equal(line, expected, goalKind);
    assert.doesNotMatch(line, /~\d+m\b|\/10m\b/, `${goalKind} duration units must not collide with meter distances`);
  }
  const route = { cumulativePathM: 32, netDisplacementM: 20, maxFrontierRadiusM: 16, revisitedSectors: 0 };
  const commute = "Gathering commute fact: ~10sec across 1 movement execution in this stage";
  for (const [label, stageMovementExecutions, stageMovementOnlineMs, stageRouteFacts, expected] of [
    ["movement without route", 1, 10_000, undefined, commute + "."],
    ["route without executions", 0, 10_000, route, undefined],
    ["movement below time threshold", 1, 9_999, route, undefined],
    ["below route distance threshold", 1, 10_000, { ...route, cumulativePathM: 15.9 }, commute + "."],
    ["at route distance threshold", 1, 10_000, { ...route, cumulativePathM: 16, maxFrontierRadiusM: 8 },
      commute + " (~16m travelled, furthest site ~8m from start)."],
  ] as const) {
    const view = renderWorkingContextSplit(workspaceOf({ goalKind: "gathering" }), undefined, {
      stageMovementExecutions, stageMovementOnlineMs, stageRouteFacts,
    });
    assert.equal(view.activeFocus.split("\n").find(line => line.startsWith("Gathering commute fact:")), expected, label);
  }
  for (const [label, extraFacts, routeFacts, expected] of [
    ["below threshold without effort", {}, { cumulativePathM: 31.9, maxFrontierRadiusM: 20, netDisplacementM: 8, revisitedSectors: 1 }, undefined],
    ["sub-32m shown once stage has >=3 runs", { stageRuns: 3, stageOnlineMs: 45_000 },
      { cumulativePathM: 12, maxFrontierRadiusM: 8, netDisplacementM: 4, furthestPosition: [15, 60, -92] as const, revisitedSectors: 2, unvisitedSectors: 0, priorVisitedSectors: 2, knownCommuteM: 12, unvisitedPathM: 0, unvisitedSpanM: 0 },
      "Exploration route fact: 0m in unvisited area (~12m travelled across 2 previously visited 16m sectors, ~4m net from stage start, furthest @(15,60,-92)); revisiting surveyed ground (2 sectors re-entered)."],
    ["sub-32m shown once stage online >=2m with 0m walked", { stageRuns: 1, stageOnlineMs: 120_000 },
      { cumulativePathM: 0, maxFrontierRadiusM: 0, netDisplacementM: 0, furthestPosition: [16, 64, -32] as const, revisitedSectors: 0, unvisitedSectors: 0, priorVisitedSectors: 1, knownCommuteM: 0, unvisitedPathM: 0, unvisitedSpanM: 0 },
      "Exploration route fact: 0m in unvisited area (~0m travelled across 1 previously visited 16m sector, ~0m net from stage start, furthest @(16,64,-32))."],
    ["omitted sector ledger", {}, { cumulativePathM: 32, maxFrontierRadiusM: 10, netDisplacementM: 8, revisitedSectors: 1 },
      "Exploration route fact: ~32m cumulative travel vs ~8m net from stage start, max reach ~10m."],
    ["purely unvisited territory", {}, { cumulativePathM: 48, maxFrontierRadiusM: 48, netDisplacementM: 48, furthestPosition: [48, 0, 0] as const, revisitedSectors: 0, unvisitedSectors: 4, priorVisitedSectors: 0, knownCommuteM: 0, unvisitedPathM: 48, unvisitedSpanM: 48, furthestUnvisitedPosition: [48, 0, 0] as const },
      "Exploration route fact: ~48m net new-territory span @(48,0,0) (~48m in 4 new 16m sectors, ~48m net from stage start)."],
    ["unvisited advance after known trunk commute", {}, { cumulativePathM: 147, maxFrontierRadiusM: 140, netDisplacementM: 140, furthestPosition: [36, 46, -186] as const, revisitedSectors: 0, unvisitedSectors: 2, priorVisitedSectors: 4, knownCommuteM: 94, unvisitedPathM: 53, unvisitedSpanM: 48, furthestUnvisitedPosition: [36, 46, -186] as const },
      "Exploration route fact: ~48m net new-territory span @(36,46,-186) (~53m in 2 new 16m sectors, ~94m in known/revisited area (4 prior sectors); ~140m net from stage start)."],
    ["portal circling touching one adjacent new sector", {}, { cumulativePathM: 197, maxFrontierRadiusM: 82, netDisplacementM: 25, furthestPosition: [10, 64, -110] as const, revisitedSectors: 4, unvisitedSectors: 1, priorVisitedSectors: 8, knownCommuteM: 185, unvisitedPathM: 12, unvisitedSpanM: 12, furthestUnvisitedPosition: [47, 60, -80] as const },
      "Exploration route fact: ~12m net new-territory span @(47,60,-80) (~12m in 1 new 16m sector, ~185m in known/revisited area (8 prior sectors); ~25m net from stage start); revisiting surveyed ground (4 sectors re-entered)."],
    ["out-and-back pacing in new sectors without prior sectors", {}, { cumulativePathM: 64, maxFrontierRadiusM: 32, netDisplacementM: 0, furthestPosition: [32, 0, 0] as const, revisitedSectors: 2, unvisitedSectors: 3, priorVisitedSectors: 0, knownCommuteM: 32, unvisitedPathM: 32, unvisitedSpanM: 32, furthestUnvisitedPosition: [32, 0, 0] as const },
      "Exploration route fact: ~32m net new-territory span @(32,0,0) (~32m in 3 new 16m sectors, ~32m in re-treaded ground; ~0m net from stage start); revisiting surveyed ground (2 sectors re-entered)."],
    ["zero unvisited territory on repeated route", {}, { cumulativePathM: 286, maxFrontierRadiusM: 168, netDisplacementM: 51, furthestPosition: [36, 51, -199] as const, revisitedSectors: 2, unvisitedSectors: 0, priorVisitedSectors: 12, knownCommuteM: 286, unvisitedPathM: 0, unvisitedSpanM: 0 },
      "Exploration route fact: 0m in unvisited area (~286m travelled across 12 previously visited 16m sectors, ~51m net from stage start, furthest @(36,51,-199)); revisiting surveyed ground (2 sectors re-entered)."],
    ["elevation-only shifts within already-visited horizontal columns", {}, { cumulativePathM: 581, maxFrontierRadiusM: 293, netDisplacementM: 212, furthestPosition: [-150, 62, -267] as const, revisitedSectors: 3, unvisitedSectors: 5, priorVisitedSectors: 13, unvisitedHorizontalSectors: 0, priorHorizontalSectors: 14, knownCommuteM: 436, unvisitedPathM: 145, unvisitedSpanM: 38, furthestUnvisitedPosition: [49, 23, -27] as const },
      "Exploration route fact: 0 new horizontal 16m sectors (~581m travelled within 14 already-visited horizontal sectors; ~145m across 5 new 8m elevation bands, ~212m net from stage start, furthest @(-150,62,-267)); revisiting surveyed ground (3 sectors re-entered)."],
    ["single elevation band shift in one already-visited horizontal column", {}, { cumulativePathM: 40, maxFrontierRadiusM: 12, netDisplacementM: 12, revisitedSectors: 0, unvisitedSectors: 1, priorVisitedSectors: 0, unvisitedHorizontalSectors: 0, priorHorizontalSectors: 1, knownCommuteM: 28, unvisitedPathM: 12, unvisitedSpanM: 12 },
      "Exploration route fact: 0 new horizontal 16m sectors (~40m travelled within 1 already-visited horizontal sector; ~12m across 1 new 8m elevation band, ~12m net from stage start)."],
    ["mixed elevation bands with one genuine new horizontal sector", {}, { cumulativePathM: 210, maxFrontierRadiusM: 180, netDisplacementM: 160, furthestPosition: [-230, 60, -310] as const, revisitedSectors: 1, unvisitedSectors: 4, priorVisitedSectors: 8, unvisitedHorizontalSectors: 1, priorHorizontalSectors: 9, knownCommuteM: 160, unvisitedPathM: 50, unvisitedSpanM: 14, furthestUnvisitedPosition: [-230, 60, -310] as const },
      "Exploration route fact: ~14m net new-territory span @(-230,60,-310) (~50m in 1 new horizontal 16m sector, ~160m in known/revisited area (9 prior sectors); ~160m net from stage start)."],
  ] as const) {
    const view = renderWorkingContextSplit(workspaceOf({ goalKind: "exploration" }), undefined, {
      ...extraFacts,
      stageRouteFacts: routeFacts,
    });
    assert.equal(view.activeFocus.split("\n").find(line => /(?:route|commute) fact:/.test(line)), expected, label);
  }
  const parentProject = workspaceOf({ workspaceId: "project", horizon: "project", goal: "Expedition" });
  const readinessCases = [
    ["unknown inventory", {}, undefined],
    ["empty carried", { assetCounts: new Map<string, number>() }, "Carried supplies & gear fact (observed): 0 carried items."],
    ["reported supplies and gear", {
      reportedAssetCounts: new Map([["pack:block", 214], ["pack:pouch", 62], ["pack:ration", 53], ["pack:cord", 16], ["pack:chalk", 5], ["pack:boots", 1], ["pack:pick", 2], ["pack:shield", 1]]),
      carriedDurability: new Map([
        ["pack:boots", { remaining: 15, maximum: 91, stacks: 1 }],
        ["pack:pick", { remaining: 250, maximum: 250, stacks: 1 }],
        ["Pick", { remaining: 2, maximum: 250, stacks: 1 }],
        ["pack:shield", { remaining: 286, maximum: 336, stacks: 1 }],
      ]),
    }, "Carried supplies & gear fact (reported): stacks block x214, pouch x62, ration x53, cord x16 (+1 more); low gear pick x2 (lowest 2/250, total 252/500), boots 15/91; intact gear shield 286/336."],
    ["namespace collision keeps qualified labels", {
      assetCounts: new Map([["alpha:rod", 3], ["beta:rod", 1]]),
    }, "Carried supplies & gear fact (observed): stacks alpha:rod x3."],
    ["durability-only reported provenance", {
      carriedOrigin: "reported" as const,
      carriedDurability: new Map([["pack:pick", { remaining: 12, maximum: 250, stacks: 1 }]]),
    }, "Carried supplies & gear fact (reported): low gear pick 12/250."],
    ["durability-only without known origin omits unverified label", {
      carriedDurability: new Map([["pack:pick", { remaining: 120, maximum: 250, stacks: 1 }]]),
    }, "Carried supplies & gear fact: intact gear pick 120/250."],
    ["partial supplies and gear", {
      carriedOrigin: "reported",
      partialAssetCounts: new Map([["pick", 1], ["ingot", 3]]),
      partialCarriedDurability: new Map([["pack:pick", { remaining: 12, maximum: 250, stacks: 1 }]]),
    }, "Carried supplies & gear fact (reported, partial): stacks ingot x3; low gear pick 12/250."],
    ["partial durability without known origin", {
      carriedDurability: new Map(),
      partialCarriedDurability: new Map([["pick", { remaining: 10, maximum: 250, stacks: 1 }]]),
    }, "Carried supplies & gear fact (partial): low gear pick 10/250."],
    ["partial counts with no visible holdings", { partialAssetCounts: new Map([["ingot", 0]]) }, undefined],
  ] as const;
  for (const [label, invFacts, expected] of readinessCases) {
    const expView = renderWorkingContextSplit(workspaceOf({ goalKind: "exploration" }), undefined, invFacts);
    assert.equal(expView.activeFocus.split("\n").find(line => line.startsWith("Carried supplies & gear fact")), expected, `exploration: ${label}`);
    assert.doesNotMatch(expView.body ?? "", /Carried supplies & gear fact/, `exploration body cache: ${label}`);
    const gatherView = renderWorkingContextSplit(workspaceOf({ goalKind: "gathering" }), undefined, invFacts);
    assert.equal(gatherView.activeFocus.split("\n").find(line => line.startsWith("Carried supplies & gear fact")), undefined, `gathering suppresses readiness: ${label}`);
    const noStage = mergeNoActiveWorkspaceFocus({}, undefined, { parentProject, ...invFacts });
    assert.equal(noStage.stateSummary?.split("\n").find(line => line.startsWith("Carried supplies & gear fact")), expected, `no-stage handoff: ${label}`);
    assert.doesNotMatch(noStage.stateBody ?? "", /Carried supplies & gear fact/, `no-stage body cache: ${label}`);
  }
});

test("open gathering and production stages report only low-durability gear", () => {
  const wear = new Map([
    ["pick", { remaining: 0, maximum: 250, stacks: 1 }],
    ["chestplate", { remaining: 5, maximum: 100, stacks: 1 }],
    ["probe", { remaining: 8, maximum: 80, stacks: 1 }],
    ["boots", { remaining: 5, maximum: 20, stacks: 1 }],
    ["gauge", { remaining: 15, maximum: 40, stacks: 1 }],
    ["shield", { remaining: 50, maximum: 60, stacks: 1 }],
  ]);
  const intact = new Map([["pick", { remaining: 16, maximum: 40, stacks: 1 }]]);
  for (const [label, stage, facts, expected] of [
    ["gathering", { goalKind: "gathering" }, { carriedDurability: wear },
      "Low-durability gear fact: pick 0/250, chestplate 5/100, probe 8/80, boots 5/20 (+1 more)."],
    ["production with partial evidence", { goalKind: "production" }, {
      carriedOrigin: "reported", partialCarriedDurability: new Map([["gauge", { remaining: 15, maximum: 40, stacks: 1 }]]),
    }, "Low-durability gear fact (reported, partial): gauge 15/40."],
    ["intact gear", { goalKind: "production" }, { carriedDurability: intact, partialCarriedDurability: wear }, undefined],
    ["exploration", { goalKind: "exploration" }, { carriedDurability: wear }, undefined],
    ["closed stage", { goalKind: "gathering", lifecycle: "closed" }, { carriedDurability: wear }, undefined],
  ] as const) {
    const { activeFocus, body } = renderWorkingContextSplit(workspaceOf(stage), undefined, facts);
    assert.equal(activeFocus.split("\n").find(line => line.startsWith("Low-durability gear fact")), expected, label);
    assert.doesNotMatch(body ?? "", /Low-durability gear fact/, label);
  }
});

test("positive sub-minute consumption is visible in each applicable ledger", () => {
  const rates = [{ resource: "fiber", kind: "count", consumed: 1, onlineWindowMs: 30_000, remainingCarried: 1 }] as const;
  for (const [goalKind, expected] of [
    ["exploration", "Exploration drain fact: fiber -1 (~20/10min, 1 left (~30sec at current drain))."],
    ["gathering", "Gathering burn-rate fact (session-wide): fiber -1 over ~30sec online (~20/10min, stock: 1 carried)."],
    ["general", "Recent consumption fact: fiber ~20/10min online."],
  ] as const) {
    const stage = workspaceOf({ goalKind, checklist: [{ id: "c", text: "Record result", status: "done", updatedAt: 1 }] });
    const { activeFocus } = renderWorkingContextSplit(stage, undefined, { explorationDrainRates: rates, sessionBurnRates: rates });
    assert.ok(activeFocus.split("\n").includes(expected), goalKind);
  }
});

test("only eligible open stages with completed checklists show recent online consumption rates", () => {
  const sessionBurnRates = [
    { resource: "noise", kind: "count", consumed: 200, onlineWindowMs: 0 },
    { resource: "idle", kind: "count", consumed: 0, onlineWindowMs: 120_000 },
    { resource: "strip", kind: "count", consumed: 1, onlineWindowMs: 600_000 },
    { resource: "gauge", kind: "durability", consumed: 12, onlineWindowMs: 600_000 },
    { resource: "fiber", kind: "count", consumed: 6, onlineWindowMs: 900_000 },
    { resource: "oil", kind: "count", consumed: 2, onlineWindowMs: 60_000 },
    { resource: "marker", kind: "count", consumed: 5, onlineWindowMs: 600_000 },
  ] as const;
  const facts = { sessionBurnRates };
  const expected = "Recent consumption fact: oil ~20/10min online; gauge ~12 dur/10min online; marker ~5/10min online.";
  const finished = [{ id: "c", text: "Record result", status: "done", updatedAt: 1 }] as const;
  for (const [kind, checklist, recent] of [
    ["construction", finished, expected], ["combat", finished, expected],
    ["general", finished, expected], ["exploration", finished, undefined], ["gathering", finished, undefined],
    ["construction", [], undefined],
  ] as const) {
    const stage = workspaceOf({ horizon: "stage", goalKind: kind, checklist: [...checklist] });
    const split = renderWorkingContextSplit(stage, undefined, facts);
    assert.equal(split.activeFocus.split("\n").find(line => line.startsWith("Recent consumption fact:")), recent, kind);
    assert.doesNotMatch(split.body ?? "", /Recent consumption fact:/, kind);
  }
  const base = { stateSummary: "Caller focus", stateBody: "Caller body" };
  const gap = mergeNoActiveWorkspaceFocus(base, undefined, facts);
  assert.equal(gap, base);
  for (const [label, continuity, line] of [
    ["suspended work", { suspendedStages: [workspaceOf({ lifecycle: "suspended" })] }, "Suspended stages (1/3):"],
    ["open agenda", { openAgendas: [{ id: "ag_1", kind: "idea", horizon: "soon", status: "open", text: "Survey the path", attempts: 0 }] }, "Next-stage agenda (open 1/12):"],
  ] as const) {
    const next = mergeNoActiveWorkspaceFocus(base, undefined, { ...facts, ...continuity });
    assert.ok(next.stateBody?.split("\n").includes(line), label);
    assert.doesNotMatch(next.stateSummary ?? "", /Recent consumption fact:/, label);
  }
});

test("recurring resupply reports up to four historical needs after the current targets", () => {
  const history = [
    { resource: "fiber", stageCount: 3, quantities: [2, 1, 2] },
    { resource: "oil", stageCount: 2, quantities: [3, 4] },
    { resource: "part", stageCount: 2, quantities: [7, 8] },
    { resource: "spool", stageCount: 2, quantities: [5, 6] },
    { resource: "tape", stageCount: 2, quantities: [9, 9] },
  ];
  const stage = workspaceOf({ needs: [{ resource: "wire", quantity: 10 }] });
  for (const [label, facts, expected] of [
    ["absent", undefined, undefined],
    ["empty", [], undefined],
    ["one resource", history.slice(0, 1), "Recurring resupply fact: fiber declared in needs across 3 recent stages (targets: 2, 1, 2)."],
    ["bounded history", history, "Recurring resupply fact: fiber declared in needs across 3 recent stages (targets: 2, 1, 2); oil declared in needs across 2 recent stages (targets: 3, 4); part declared in needs across 2 recent stages (targets: 7, 8); spool declared in needs across 2 recent stages (targets: 5, 6)."],
  ] as const) {
    const split = renderWorkingContextSplit(stage, undefined, { recurringResupplyFacts: facts });
    const lines = split.activeFocus.split("\n");
    assert.ok(lines.includes("Declared needs (budget only, not owned): wire x10"), label);
    assert.ok(!lines.some(line => line.startsWith("Recurring resupply fact:")), label);
    assert.equal((split.body ?? "").split("\n").find(line => line.startsWith("Recurring resupply fact:")), expected, label);
  }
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
        { id: "chk_11", text: "Find survey markers", status: "pending" as const, updatedAt: 11 },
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
        /- \[ \] chk_11: Find survey markers/,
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

test("stage overview shows full continuity when choosing a stage and a compact agenda during active work", () => {
  const workspace = workspaceOf({ horizon: "stage", parentMilestoneId: "ms_4" });
  const openAgendas = Array.from({ length: 7 }, (_, i) => ({
    id: "ag_" + (i + 1), kind: "idea" as const, status: "open" as const, attempts: 0,
    text: i === 6 ? "x".repeat(180) : "Later", horizon: i === 6 ? "soon" as const : "later" as const,
    ...(i === 6 ? { note: "remember" } : {}),
  }));
  const facts = {
    openAgendas, maxOpenAgendas: 9, affectSummary: "curious",
    suspendedStages: [{
      ...workspaceOf({ workspaceId: "ws_paused", lifecycle: "suspended", goal: "Inspect the crossing" }),
      checklistDone: 1, checklistTotal: 3,
      switchKind: "blocked" as const, switchReason: "Crossing flooded",
    }],
  };
  const suspendedLines = ["Suspended stages (1/3):", "- ws_paused: Inspect the crossing (1/3 done) [blocked: Crossing flooded]"];
  for (const [label, statuses, runs, compact, progress] of [
    ["working below threshold", ["active", "blocked"], 99, true, undefined],
    ["stalled at threshold", ["active"], 100, false,
      "Progress fact: 100 run(s) (~2min online) since last checklist/milestone completion."],
    ["stalled above threshold with a blocker", ["pending", "blocked"], 101, false,
      "Progress fact: 101 run(s) (~2min online) since last checklist/milestone completion, 1 blocked."],
    ["all blocked below threshold", ["blocked"], 0, false, undefined],
    ["all remaining items blocked below threshold", ["done", "blocked", "dropped"], 0, false, undefined],
    ["complete below threshold", ["done"], 1, false, undefined],
    ["complete at threshold", ["done"], 100, false, undefined],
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
    assert.deepEqual(lines.filter(line => /^(?:Suspended stages|- ws_paused:)/.test(line)), compact ? [] : suspendedLines, label);
    assert.equal(lines.find((line) => line.startsWith("Next-stage agenda")), compact
      ? "Next-stage agenda: 7/9 open (query context__agenda when choosing the next stage)."
      : "Next-stage agenda (open 7/9):", label);
    assert.equal(lines.filter((line) => line.startsWith("- ag_")).length, compact ? 0 : 6, label);
    assert.equal(lines.find((line) => line.startsWith("Progress fact:")), progress, label);
  }
  for (const [label, overrides] of [
    ["project", { horizon: "project" }],
    ["closed stage", { lifecycle: "closed" }],
  ] as const) {
    const overview = renderWorkingContextOverview({ ...workspace, ...overrides }, undefined, facts);
    assert.ok(overview.includes(suspendedLines.join("\n")), label);
    assert.match(overview, /Next-stage agenda \(open 7\/9\):\n- ag_7 /, label);
  }
  const overview = renderWorkingContextOverview({ ...workspace, lifecycle: "suspended" }, undefined, facts);
  assert.ok(overview.includes(suspendedLines.join("\n")));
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
    "Milestones (1/2 done):", "Checklist (1/2 done):", "Map the banks", "Survey complete", "Record width", "12 metres", "operation: read",
    "Workspace ws_1 (revision 3, open)", "Goal: Verify the crossing\nCurrent method: historical note"]) {
    assert.ok(body.includes(fact), fact);
    assert.ok(!activeFocus.includes(fact), fact);
  }
  for (const fact of ["Current method: Measure the span", "[>] cross: Inspect route", "[!] depth: Record depth (reading unavailable)"]) {
    assert.ok(activeFocus.includes(fact), fact);
    assert.ok(!body.includes(fact), fact);
  }
});

test("the cached workspace body and current method survive changing live facts at the overview limit", () => {
  const currentMethod = "Repeat the measurement at the recorded coordinates and compare both readings.";
  const stage = workspaceOf({
    horizon: "stage", parentWorkspaceId: "project", currentMethod,
    detour: { reason: "Compare an earlier reading", startedAt: 1 },
    needs: [{ resource: "probe", quantity: 12 }],
    milestones: Array.from({ length: 6 }, (_, i) => ({
      id: `m${i}`, title: `Survey ${i}: ${"Compare both reference readings. ".repeat(4)}`,
      status: "done", evidence: "Recorded at the survey site.", updatedAt: 1,
    })),
    checklist: [
      { id: "measure", text: "Measure the next site", status: "active", updatedAt: 1 },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `step${i}`, text: "Check the reference coordinates. ".repeat(4),
        status: "done" as const, evidence: `Reading ${i} verified.`, updatedAt: 1,
      })),
    ],
  });
  const continuity: WorkspaceRuntimeFacts = {
    parentProject: workspaceOf({
      workspaceId: "project", horizon: "project", needs: [{ resource: "probe", quantity: 12 }],
      anchors: [{ id: "a1", label: "Station", location: "upper @ (2,3,4)", createdAt: 1 }],
      constraints: [{ id: "limit", text: "Keep both reference readings.", evidenceRefs: [] }],
    }),
    knownSpaces: ["upper", "lower"],
    suspendedStages: [workspaceOf({ workspaceId: "paused", lifecycle: "suspended", goal: "Survey the boundary" })],
    openAgendas: [{ id: "ag_1", kind: "idea", horizon: "soon", status: "open", text: "Return to the boundary", attempts: 0 }],
  };
  const observations: WorkspaceRuntimeFacts = {
    affectSummary: "Rechecking observations. ".repeat(6),
    localAccessFrictionFact: `Local access friction fact: ${"Repeated approaches. ".repeat(14)}`,
    cultivatedPlotFact: `Cultivation fact: ${"Observed plots. ".repeat(18)}`,
    showFacilityPerimeterInActiveStage: true, facilityPerimeterFact: "Facility maintenance fact: 3 open readings.",
    assetCounts: new Map([["probe", 1]]), storageAssetCounts: new Map([["probe", 2]]),
    carriedDurability: new Map([["probe", { remaining: 5, maximum: 100, stacks: 1 }]]),
    projectReworkFact: { resupplyStagesSinceParentMilestone: 3, resupplyOnlineMs: 240_000 },
    durableDepletionFacts: [{ resource: "probe", depletedCount: 2, replacedCount: 1, onlineWindowMs: 600_000 }],
    stageRuns: 42, stageOnlineMs: 900_000, stageMovementExecutions: 37, stageMovementOnlineMs: 480_000,
    stageRouteFacts: { cumulativePathM: 65, netDisplacementM: 15, maxFrontierRadiusM: 25, revisitedSectors: 3 },
    sessionBurnRates: [{ resource: "probe", kind: "durability", consumed: 20, onlineWindowMs: 600_000 }],
    spaceFrontierStagnation: { space: "upper", zeroNewSectorStages: 3, cumulativeKnownPathM: 90, totalVisitedSectors: 12 },
    recentStageMixFact: { resupplyStages: 3, resupplyOnlineMs: 240_000, explorationStages: 1, explorationOnlineMs: 60_000, windowStages: 4 },
    recurringResupplyFacts: [{ resource: "probe", stageCount: 3, quantities: [4, 8, 12] }],
    currentPosition: [10, 3, 4], currentSpace: "upper", recentUnfinishedSwitches: 3, runsSinceLastProgress: 100,
    detourOnlineMs: 360_000, methodRevisionsSinceProgress: 3, recentActionCounts: [{ action: "measure", count: 12 }],
    approachLedgerFact: {
      projectWorkspaceId: "project", closedStagesWithoutMilestone: 3, stagesSinceLastRetrospective: 2,
      totalOnlineMs: 720_000, reworkAndUpkeepOnlineMs: 180_000, totalMovementOnlineMs: 120_000,
      totalKnownCommuteM: 45, detourCount: 1, setbackCount: 2, byGoalKind: {}, topLosses: [],
    },
  };
  const reference = renderWorkingContextSplit(stage, undefined, continuity).body;
  assert.ok(reference);
  assert.ok(reference.includes("Keep both reference readings."));
  assert.ok(reference.endsWith("Read details with context__workspace (operation: read, workspaceId: ws_1)."));
  // Slow macro facts anchor in the cached body, so only per-step observations stay volatile.
  const macroFacts: WorkspaceRuntimeFacts = {
    projectReworkFact: observations.projectReworkFact,
    durableDepletionFacts: observations.durableDepletionFacts,
    recentStageMixFact: observations.recentStageMixFact,
    recurringResupplyFacts: observations.recurringResupplyFacts,
  };
  const liveObservations: WorkspaceRuntimeFacts = {
    ...observations,
    projectReworkFact: undefined,
    durableDepletionFacts: undefined,
    recentStageMixFact: undefined,
    recurringResupplyFacts: undefined,
  };
  for (const [label, facts, expectedFact, inFocus] of [
    ["quiet", {}, "Next-stage agenda (open 1/12):", false],
    ["stalled", { runsSinceLastProgress: 100 }, "- ag_1 [idea, soon]: Return to the boundary", false],
    ["busy", liveObservations, "Gathering commute fact: ~8min across 37 movement executions", true],
    ["exploration drain and carried reserves", { ...liveObservations, inferredGoalKind: "exploration",
      explorationDrainRates: liveObservations.sessionBurnRates,
      assetCounts: new Map([["cell", 3], ["spent", 2], ["faulty", 1]]),
      resourceMetrics: { charge: { perUnit: { cell: 5 }, excludedItems: ["spent", "faulty"] } },
    }, "charge 15 [cell x3 (+5)] (excluded: spent x2, faulty x1)", true],
    ["partial inventory in another space", { ...liveObservations, assetCounts: undefined,
      partialAssetCounts: new Map([["probe", 3]]), verifiedStorageAssetCounts: new Map([["probe", 1]]),
      carriedDurability: undefined, partialCarriedDurability: observations.carriedDurability, currentSpace: "lower",
    }, "probe >=3 carried (partial) + 1 stored", true],
  ] as const) {
    const runtime = { ...continuity, ...facts };
    const { body, activeFocus } = renderWorkingContextSplit(stage, undefined, runtime);
    assert.equal(body, reference, label);
    assert.ok(activeFocus.split("\n").includes(`Current method: ${currentMethod}`), label);
    assert.equal(activeFocus.includes(expectedFact), inFocus, `${label}: expected ${inFocus ? "focus" : "body"} "${expectedFact}"`);
    if (!inFocus) assert.ok(body?.includes(expectedFact), `${label}: missing "${expectedFact}" in body`);
    const limit = DEFAULT_WORKING_CONTEXT_LIMITS.maxOverviewChars;
    assert.ok(body.length <= limit && activeFocus.length <= limit, label);
    assert.ok(renderWorkingContextOverview(stage, undefined, runtime).length <= limit, label);
    if (label === "busy") assert.ok(body.length + activeFocus.length > limit, label);
  }
  const macro = renderWorkingContextSplit(stage, undefined, { ...continuity, ...macroFacts });
  assert.notEqual(macro.body, reference);
  for (const fact of ["Project rework fact:", "Durable depletion fact:", "Recent stage time fact:", "Recurring resupply fact:"]) {
    assert.ok(macro.body?.includes(fact), `${fact} anchored in body`);
    assert.ok(!macro.activeFocus.includes(fact), `${fact} left the focus`);
  }
  for (const [label, fields] of [
    ["active rows before the method exceed the focus budget", {
      milestones: stage.milestones?.map(item => ({ ...item, status: "active" as const })),
      checklist: stage.checklist?.map(item => ({ ...item, status: "pending" as const })),
    }],
    ["anchor notes after the method exceed the focus budget", {
      anchors: Array.from({ length: 6 }, (_, i) => ({
        id: `s${i}`, label: "Station", location: `upper @ (${i},3,4)`, createdAt: 1,
        note: "Repeat the recorded observations at this location. ".repeat(16),
      })),
    }],
  ] as const) {
    const workspace = { ...stage, ...fields };
    const facts = { ...continuity, ...observations };
    const limit = DEFAULT_WORKING_CONTEXT_LIMITS.maxOverviewChars;
    const full = renderWorkingContextSplit(workspace, { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 8_000 }, facts);
    assert.ok(full.activeFocus.length > limit, label);
    const { activeFocus } = renderWorkingContextSplit(workspace, undefined, facts);
    assert.ok(activeFocus.length <= limit, label);
    assert.match(activeFocus, /workspace overview truncated/, label);
    assert.deepEqual(activeFocus.split("\n").filter(line => line.startsWith("Current method:")), [`Current method: ${currentMethod}`], label);
  }
});

test("split layout anchors slow macro facts in a byte-stable body while live observations churn the focus", () => {
  const stage = workspaceOf({
    horizon: "stage",
    goalKind: "gathering",
    goal: "Gather fiber safely",
    needs: [{ resource: "fiber", quantity: 10 }],
    checklist: [{ id: "gather", text: "Gather fiber", status: "active", updatedAt: 1 }],
  });
  const macroFacts: WorkspaceRuntimeFacts = {
    projectReworkFact: { resupplyStagesSinceParentMilestone: 2, resupplyOnlineMs: 159_000 },
    durableDepletionFacts: [{ resource: "probe", depletedCount: 2, replacedCount: 1, onlineWindowMs: 600_000 }],
    recentStageMixFact: { resupplyStages: 2, resupplyOnlineMs: 120_000, explorationStages: 1, explorationOnlineMs: 60_000, windowStages: 4 },
    recurringResupplyFacts: [{ resource: "fiber", stageCount: 2, quantities: [6, 10] }],
    openAgendas: [{ id: "ag_1", kind: "idea", horizon: "soon", status: "open", text: "Return to the ridge", attempts: 0 }],
  };
  const slowFacts = [
    "Workspace ws_1 (revision 3, open, stage, gathering)",
    "Goal: Gather fiber safely",
    "Project rework fact:",
    "Durable depletion fact:",
    "Recent stage time fact:",
    "Recurring resupply fact:",
    "Next-stage agenda",
  ];
  const base = renderWorkingContextSplit(stage, undefined, macroFacts);
  assert.ok(base.body);
  const combined = [base.body, base.activeFocus].join("\n");
  const overview = renderWorkingContextOverview(stage, undefined, macroFacts);
  for (const fact of slowFacts) {
    assert.ok(base.body!.includes(fact), `${fact} anchored in body`);
    assert.ok(!base.activeFocus.includes(fact), `${fact} left the focus`);
    assert.ok(overview.includes(fact), `${fact} kept in the overview`);
    assert.ok(combined.includes(fact), `${fact} kept in body + focus`);
  }
  assert.ok(base.body!.includes("Durable depletion fact: probe depleted 2x (replaced 1x) over ~15min online."), "long-lived durable depletion quantizes into 15-min bucket in body");
  assert.ok(overview.includes("Durable depletion fact: probe depleted 2x (replaced 1x) over ~10min online."), "overview retains exact durable duration");
  // Short (<10min) durable depletion stays exact in volatile focus.
  const shortDepletion = renderWorkingContextSplit(stage, undefined, {
    ...macroFacts,
    durableDepletionFacts: [{ resource: "probe", depletedCount: 2, replacedCount: 1, onlineWindowMs: 180_000 }],
  });
  assert.ok(shortDepletion.activeFocus.includes("Durable depletion fact: probe depleted 2x (replaced 1x) over ~3min online."));
  assert.ok(!shortDepletion.body!.includes("Durable depletion fact:"));
  // Per-step observations must not move the cached body by a single byte.
  for (const [label, live] of [
    ["affect", { affectSummary: "Focused and curious" }],
    ["stage age", { stageOnlineMs: 900_000, stageRuns: 40 }],
    ["session burn", { sessionBurnRates: [{ resource: "fiber", kind: "count", consumed: 4, onlineWindowMs: 1_200_000, remainingCarried: 3 }] }],
    ["durable clock tick inside 15min bucket", { durableDepletionFacts: [{ resource: "probe", depletedCount: 2, replacedCount: 1, onlineWindowMs: 660_000 }] }],
    ["moved", { currentPosition: [123, 45, 678] }],
  ] as const) {
    const next = renderWorkingContextSplit(stage, undefined, { ...macroFacts, ...live });
    assert.equal(next.body, base.body, label);
  }
  const nextBucket = renderWorkingContextSplit(stage, undefined, {
    ...macroFacts,
    durableDepletionFacts: [{ resource: "probe", depletedCount: 2, replacedCount: 1, onlineWindowMs: 1_380_000 }],
  });
  assert.ok(nextBucket.body!.includes("Durable depletion fact: probe depleted 2x (replaced 1x) over ~30min online."));
  const churned = renderWorkingContextSplit(stage, undefined, {
    ...macroFacts, affectSummary: "Focused and curious", stageOnlineMs: 900_000, stageRuns: 40,
    sessionBurnRates: [{ resource: "fiber", kind: "count", consumed: 4, onlineWindowMs: 1_200_000, remainingCarried: 3 }],
  });
  assert.match(churned.activeFocus, /Affect: Focused and curious/);
  assert.match(churned.activeFocus, /Stage duration fact: ~15min online/);
  assert.match(churned.activeFocus, /Gathering burn-rate fact \(session-wide\): fiber -4/);
  assert.ok(churned.activeFocus.length < (churned.body?.length ?? 0));
  // Non-split overview keeps orientation compaction for mature progressing stages.
  const matureOverview = renderWorkingContextOverview(stage, undefined, {
    ...macroFacts,
    stageRuns: 8,
    runsSinceLastProgress: 2,
  });
  assert.doesNotMatch(matureOverview, /Recent stage time fact:/);
  assert.doesNotMatch(matureOverview, /Recurring resupply fact:/);
});

test("changing live distance preserves the workspace body across moves while goal updates refresh it", () => {
  const ws = workspaceOf({
    summaryRevision: 3,
    goal: "Survey the crossing",
    anchors: [{ id: "crossing", label: "survey marker", location: "the_upper (0, 0, 0)", createdAt: 1 }],
    checklist: [{ id: "mapped", status: "done", text: "Map crossing", evidence: "Survey\nrecorded", updatedAt: 2 }],
  });
  const parentProject = workspaceOf({
    workspaceId: "ws_proj", horizon: "project",
    anchors: [{ id: "anc_1", label: "gate", location: "(4, 0, 0)", note: "route entry", createdAt: 1 }],
  });
  const first = mergeWorkingContextFocus({}, ws, undefined, { parentProject, isMacroRetrospective: true, currentPosition: [1, 0, 0] });
  const next = mergeWorkingContextFocus({}, ws, undefined, { parentProject, isMacroRetrospective: true, currentPosition: [12, 0, 0] });
  assert.equal(next.stateBody, first.stateBody);
  assert.match(next.stateBody!, /- Project anchors: anc_1 \[gate\] @ \(4, 0, 0\) \(route entry\)/);
  assert.match(next.stateBody!, /- Project findings \(editable\): wf_1 \(extracted\) The area is flat/);
  assert.match(next.stateBody!, /- Project guardrails \(editable\): Stay within 10 blocks/);
  for (const maxOverviewChars of [700, 800, 900]) {
    const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars };
    const body = renderWorkingContextSplit(ws, limits, { parentProject, isMacroRetrospective: true }).body;
    for (const currentSpace of [undefined, "atlas:upper", "lower"]) {
      const moved = renderWorkingContextSplit(ws, limits, { parentProject, isMacroRetrospective: true, currentSpace, currentPosition: [123456, 1, 1] });
      assert.equal(moved.body, body, `moving near the ${maxOverviewChars}-character limit in ${currentSpace}`);
    }
  }
  assert.match(next.stateBody!, /Map crossing \(evidence: Survey recorded\)/);
  assert.match(next.stateSummary!, /~12m/);
  assert.doesNotMatch(next.stateSummary!, /Checklist:/);
  const revised = mergeWorkingContextFocus({}, { ...ws, goal: "Inspect the channel", revision: 4 }, undefined, { parentProject });
  assert.match(revised.stateBody!, /revision 4/);
  assert.notEqual(revised.stateBody, first.stateBody);
  assert.match(revised.stateBody!, /Goal: Inspect the channel/);
  assert.doesNotMatch(revised.stateBody!, /Goal: Survey the crossing/);
});

test("shows suspended stage switch facts while preserving workspace state and the active goal", () => {
  const stage = workspaceOf({
    horizon: "stage",
    goal: "Take measurements",
    checklist: [{ id: "measure", text: "Read the gauge", status: "done", updatedAt: 1 }],
  });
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
    assert.equal(lines.find(line => line.startsWith("- Project guardrails (editable):")), "- Project guardrails (editable): Stay within 10 blocks", label);
    assert.deepEqual(lines.filter(line => line.startsWith("Goal:")), ["Goal: Take measurements"], label);
    assert.deepEqual({ stage, runtimeFacts }, before, label);
  }
});

test("a gap between stages preserves the caller focus and shows only available continuity facts", () => {
  const base = { stateBody: "Caller body", stateSummary: "Caller summary", activeTaskIds: ["t"] };
  assert.equal(mergeNoActiveWorkspaceFocus(base, undefined, { recentUnfinishedSwitches: 1 }), base);
  for (const [label, facts, expectedCount] of [
    ["default window", { recentUnfinishedSwitches: 2 }, "2 unfinished stage switch(es) in the last 60 run(s)"],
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
    suspendedStages: [{
      ...workspaceOf({ workspaceId: "ws_paused", lifecycle: "suspended", goal: "Inspect site" }),
      checklistDone: 2, checklistTotal: 3,
      switchKind: "reprioritize", switchReason: "Survey first",
    }],
    openAgendas: [{ id: "ag_1", kind: "idea", status: "open", text: "Return to ridge", horizon: "soon", attempts: 0 }],
    openAgendaCount: 8, maxOpenAgendas: 10,
  });
  assert.match(gap.stateBody!, /^Caller body\n\nLong-horizon project .*Survey region/);
  assert.ok(gap.stateBody?.includes(
    "Suspended stages (1/3):\n- ws_paused: Inspect site (2/3 done) [reprioritize: Survey first]"
  ));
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
        runsSinceLastProgress: 100,
        onlineNowMs: 1_000 + 5 * 60_000,
        methodRevisionsSinceProgress: 1,
        recentActionCounts: [
          { action: "move.explore_toward", count: 9 },
          { action: "world.inspect_box", count: 4 },
        ],
      },
      expectedSubstring:
        "Progress fact: 100 run(s) (~5min online) since last checklist/milestone completion; top actions since last progress: move.explore_toward x9, world.inspect_box x4.",
      forbidden: /method revision/,
    },
    {
      label: "2+ method revisions and top 3 actions render factually",
      facts: {
        stageWorkspaceId: stage.workspaceId,
        runsSinceLastProgress: 115,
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
        "Progress fact: 115 run(s) (~30min online) since last checklist/milestone completion, 5 method revision(s); top actions since last progress: move.explore_toward x23, world.inspect_box x18, entity.observe x7.",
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

test("ResourceMetricCatalog aggregates interchangeable supplies in Declared needs, Carried supplies, and burn-rate facts", () => {
  const catalog = {
    fuel: {
      unit: "MJ",
      companionMetric: "burn_bonus",
      perUnit: { coal_block: 8, peat: 2, timber: 5 },
      excludedItems: ["volatile_sludge"],
    },
    burn_bonus: {
      unit: "bonus",
      perUnit: { coal_block: 12.8, peat: 1.2, timber: 6 },
      excludedItems: ["volatile_sludge"],
    },
  } as const;
  const stage = workspaceOf({
    horizon: "stage",
    goalKind: "gathering",
    goal: "Prepare expedition fuel",
    needs: [
      { resource: "fuel", quantity: 60, note: "expedition energy" },
      { resource: "rope", quantity: 4 },
    ],
    checklist: [{ id: "chk_1", text: "Stockpile fuel", status: "active", updatedAt: 1_000 }],
  });

  const explorationStage = workspaceOf({
    horizon: "stage",
    goalKind: "exploration",
    goal: "Scout frontier",
    needs: [{ resource: "fuel", quantity: 60, note: "expedition energy" }],
    checklist: [{ id: "chk_1", text: "Map frontier", status: "active", updatedAt: 1_000 }],
  });

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly target: typeof stage;
    readonly facts: Parameters<typeof renderWorkingContextOverview>[2];
    readonly expected: readonly string[];
    readonly forbidden?: readonly RegExp[];
  }> = [
    {
      label: "carried + remembered metric totals exclude adverse items and keep companion reserve",
      target: explorationStage,
      facts: {
        resourceMetrics: catalog,
        assetCounts: new Map([
          ["coal_block", 4],
          ["timber", 3],
          ["volatile_sludge", 5],
        ]),
        storageAssetCounts: new Map([["peat", 10], ["volatile_sludge", 20]]),
      },
      expected: [
        "Declared needs (carried and remembered storage vs budget): fuel 47 MJ carried + 20 MJ remembered (unverified) / 60 MJ [short 13 MJ verified; 20 MJ remembered] (expedition energy)",
        "Carried supplies & gear fact (observed): stacks volatile_sludge x5, coal_block x4, timber x3; fuel 47 MJ (69.2 bonus) [coal_block x4 (+8/+12.8), timber x3 (+5/+6)] (excluded: volatile_sludge x5).",
        "Observed carried shortfalls: fuel short 13 MJ.",
      ],
    },
    {
      label: "verified storage + low-yield carried items show exact shortfall",
      target: explorationStage,
      facts: {
        resourceMetrics: catalog,
        assetCounts: new Map([["peat", 5]]),
        verifiedStorageAssetCounts: new Map([["timber", 2]]),
      },
      expected: [
        "Declared needs (carried and verified storage vs budget): fuel 10 MJ carried + 10 MJ stored / 60 MJ [short 40 MJ] (expedition energy)",
        "fuel 10 MJ (6 bonus) [peat x5 (+2/+1.2)]",
      ],
    },
    {
      label: "metric gathering burn-rate renders unit labels and combined stock",
      target: stage,
      facts: {
        resourceMetrics: catalog,
        assetCounts: new Map([["coal_block", 4], ["rope", 4]]),
        sessionBurnRates: [{
          resource: "fuel",
          kind: "metric",
          unit: "MJ",
          consumed: 20,
          onlineWindowMs: 600_000,
          remainingCarried: 32,
          storedRemembered: 10,
        }],
      },
      expected: [
        "Gathering burn-rate fact (session-wide): fuel -20 MJ over ~10min online (~20 MJ/10min, stock: 32 MJ carried + 10 MJ remembered).",
      ],
    },
    {
      label: "metric exploration drain renders unit labels and runway",
      target: explorationStage,
      facts: {
        stageWorkspaceId: explorationStage.workspaceId,
        resourceMetrics: catalog,
        assetCounts: new Map([["coal_block", 4]]),
        explorationDrainRates: [{
          resource: "fuel",
          kind: "metric",
          unit: "MJ",
          consumed: 20,
          onlineWindowMs: 600_000,
          remainingCarried: 32,
        }],
      },
      expected: [
        "Exploration drain fact: fuel -20 MJ (~20 MJ/10min, 32 MJ left (~16min at current drain)).",
      ],
    },
    {
      label: "absent catalog falls back to plain item-count accounting",
      target: stage,
      facts: {
        assetCounts: new Map([["coal_block", 4], ["rope", 4]]),
      },
      expected: [
        "Declared needs (observed vs budget): fuel 0/60 [short 60] (expedition energy), rope 4/4 [met]",
      ],
      forbidden: [/MJ|bonus/],
    },
    {
      label: "declared need using metric unit alias resolves carried and stored metric totals",
      target: workspaceOf({
        horizon: "stage",
        goalKind: "gathering",
        goal: "Top up expedition fuel",
        needs: [{ resource: "mj", quantity: 60 }],
        checklist: [{ id: "chk_1", text: "Stockpile fuel", status: "active", updatedAt: 1_000 }],
      }),
      facts: {
        resourceMetrics: catalog,
        assetCounts: new Map([["coal_block", 4], ["timber", 3]]),
        verifiedStorageAssetCounts: new Map([["peat", 5]]),
      },
      expected: [
        "Declared needs (carried and verified storage vs budget): mj 47 MJ carried + 10 MJ stored / 60 MJ [short 3 MJ]",
        "Observed carried shortfalls: mj short 13 MJ.",
      ],
    },
  ];

  for (const c of cases) {
    const overview = renderWorkingContextOverview(c.target, undefined, c.facts);
    for (const expected of c.expected) {
      assert.ok(overview.includes(expected), `${c.label} missing "${expected}" in:\n${overview}`);
    }
    for (const pattern of c.forbidden ?? []) {
      assert.doesNotMatch(overview, pattern, c.label);
    }
  }
});

test("resolveResourceMetric resolves unique unit aliases without hijacking item names or ambiguous units", () => {
  const catalog = {
    primary_pool: { unit: "fuelPts", perUnit: { ration_a: 5, coal: 8 }, excludedItems: ["bad_ration"] },
    secondary_pool: { unit: "sat", perUnit: { ration_a: 6 } },
    item_named_unit: { unit: "coal", perUnit: { peat: 2 } },
    dup_a: { unit: "sharedUnit", perUnit: { cell_a: 1 } },
    dup_b: { unit: "shared_unit", perUnit: { cell_b: 1 } },
  } as const;

  const cases: ReadonlyArray<{ readonly label: string; readonly input: string; readonly expectedKey: string | undefined }> = [
    { label: "exact key", input: "primary_pool", expectedKey: "primary_pool" },
    { label: "normalized key", input: "PRIMARY-POOL", expectedKey: "primary_pool" },
    { label: "exact unit", input: "fuelPts", expectedKey: "primary_pool" },
    { label: "lowercase unit", input: "fuelpts", expectedKey: "primary_pool" },
    { label: "underscore/hyphen separated compact unit", input: "fuel_pts", expectedKey: "primary_pool" },
    { label: "secondary unique unit", input: "SAT", expectedKey: "secondary_pool" },
    { label: "never hijacks perUnit item name matching another metric unit", input: "coal", expectedKey: undefined },
    { label: "never hijacks excluded item name", input: "bad_ration", expectedKey: undefined },
    { label: "ordinary contributor item returns undefined", input: "ration_a", expectedKey: undefined },
    { label: "ambiguous normalized/compact unit across two metrics returns undefined", input: "sharedUnit", expectedKey: undefined },
    { label: "ambiguous underscore variant across two metrics returns undefined", input: "shared_unit", expectedKey: undefined },
    { label: "empty input returns undefined", input: "   ", expectedKey: undefined },
  ];

  for (const c of cases) {
    assert.equal(resolveResourceMetric(c.input, catalog)?.key, c.expectedKey, c.label);
  }
  assert.equal(resolveResourceMetric("fuelPts", undefined), undefined, "absent catalog");
});

test("separates loss channels and expands the approach ledger only for macro retrospectives", () => {
  const parentProject = workspaceOf({ workspaceId: "project", horizon: "project" });
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "project" });
  const fact: ApproachExpenditureLedgerFact = {
    projectWorkspaceId: "project", closedStagesWithoutMilestone: 3, stagesSinceLastRetrospective: 3,
    totalOnlineMs: 600_000, reworkAndUpkeepOnlineMs: 60_000, totalMovementOnlineMs: 0, totalKnownCommuteM: 0,
    detourCount: 0, setbackCount: 0, byGoalKind: {},
    topLosses: [
      { resource: "bulk", kind: "count", totalConsumed: 99, meanPerStage: 33 },
      { resource: "gauge", kind: "durability", totalConsumed: 40, meanPerStage: 13.33, verifiedStageRunway: 2 },
      { resource: "energy", kind: "metric", unit: "MJ", totalConsumed: 30, meanPerStage: 10, verifiedStageRunway: 1.5 },
      { resource: "ammo", kind: "count", totalConsumed: 12, meanPerStage: 4 },
      { resource: "spare", kind: "durability", totalConsumed: 8, meanPerStage: 2.67 },
    ],
  };
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 4_000 };
  const lineFor = (runtimeFacts: WorkspaceRuntimeFacts) => {
    const view = renderWorkingContextSplit(stage, limits, runtimeFacts);
    return view.activeFocus.split("\n").find(row => row.startsWith("- Approach ledger"));
  };
  const normal = lineFor({ parentProject, approachLedgerFact: fact })!;
  assert.ok(normal.length <= 420, normal);
  assert.ok(normal.includes("bulk -99 units"), normal);
  assert.ok(normal.includes("gauge -40 dur (runway 2 stg)"), normal);
  assert.ok(normal.includes("energy -30 MJ (runway 1.5 stg)"), normal);
  assert.ok(!normal.includes("ammo"), "the normal ledger shows only three top losses");
  assert.doesNotMatch(normal, /\b(?:should|must|recommend|craft|upgrade|instead)\b/i);

  const expanded = lineFor({ parentProject, approachLedgerFact: fact, isMacroRetrospective: true })!;
  assert.ok(expanded.includes("ammo -12 units"), expanded);
  assert.ok(!expanded.includes("spare"), "the expanded ledger shows four top losses");
  assert.doesNotMatch(expanded, /\b(?:should|must|recommend|craft|upgrade|instead)\b/i);
});

test("renders four individual durable depletions plus one prefix-family rollup", () => {
  const facts: WorkspaceRuntimeFacts = { durableDepletionFacts: [
    { resource: "gauge", depletedCount: 5, replacedCount: 0, onlineWindowMs: 60_000 },
    { resource: "probe", depletedCount: 4, replacedCount: 0, onlineWindowMs: 120_000 },
    { resource: "seal", depletedCount: 3, replacedCount: 0, onlineWindowMs: 180_000 },
    { resource: "cell", depletedCount: 2, replacedCount: 0, onlineWindowMs: 240_000 },
    { resource: "spool", depletedCount: 2, replacedCount: 0, onlineWindowMs: 300_000 },
    { resource: "kit_*", depletedCount: 9, replacedCount: 3, itemCount: 4, onlineWindowMs: 360_000 },
  ] };
  const gap = mergeNoActiveWorkspaceFocus({}, undefined, facts);
  const line = gap.stateSummary!.split("\n").find(entry => entry.startsWith("Durable depletion fact:"))!;
  assert.ok(line.includes("gauge depleted 5x"), line);
  assert.ok(line.includes("cell depleted 2x"), line);
  assert.ok(!line.includes("spool"), "the fifth individual entry is bounded out");
  assert.ok(line.includes("kit_* combined depleted 9x across 4 items (3x replaced) over ~6min online"), line);
  assert.doesNotMatch(line, /\b(?:should|must|recommend|craft|upgrade|instead)\b/i);
});

test("durable depletion facts append current carried counts only when complete inventory is known", () => {
  const depletionFacts = [
    { resource: "gauge", depletedCount: 6, replacedCount: 14, onlineWindowMs: 180_000 },
    { resource: "probe", depletedCount: 2, replacedCount: 0, onlineWindowMs: 60_000 },
    { resource: "seal", depletedCount: 3, replacedCount: 1, unitMaxDurability: 100, onlineWindowMs: 120_000 },
    { resource: "kit_*", depletedCount: 9, replacedCount: 3, itemCount: 4, onlineWindowMs: 360_000 },
  ];
  const stage = workspaceOf({ horizon: "stage", goalKind: "gathering" });
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly extraFacts: Partial<WorkspaceRuntimeFacts>;
    readonly expected: string;
  }> = [
    {
      label: "observed complete counts show carried stock including explicit zero and omit synthetic family rollups",
      extraFacts: { assetCounts: new Map([["gauge", 8], ["lab:seal", 3]]) },
      expected:
        "Durable depletion fact: gauge depleted 6x (replaced 14x, now 8 carried) over ~3min online; " +
        "probe depleted 2x (now 0 carried) over ~1min online; " +
        "seal depleted 3x (replaced 1x, unit capacity 100 dur, now 3 carried) over ~2min online; " +
        "kit_* combined depleted 9x across 4 items (3x replaced) over ~6min online.",
    },
    {
      label: "reported complete counts show carried stock including zero on empty inventory",
      extraFacts: { reportedAssetCounts: new Map() },
      expected:
        "Durable depletion fact: gauge depleted 6x (replaced 14x, now 0 carried) over ~3min online; " +
        "probe depleted 2x (now 0 carried) over ~1min online; " +
        "seal depleted 3x (replaced 1x, unit capacity 100 dur, now 0 carried) over ~2min online; " +
        "kit_* combined depleted 9x across 4 items (3x replaced) over ~6min online.",
    },
    {
      label: "ambiguous namespace alias omits carried count for that item without guessing",
      extraFacts: { assetCounts: new Map([["a:gauge", 2], ["b:gauge", 5], ["probe", 1]]) },
      expected:
        "Durable depletion fact: gauge depleted 6x (replaced 14x) over ~3min online; " +
        "probe depleted 2x (now 1 carried) over ~1min online; " +
        "seal depleted 3x (replaced 1x, unit capacity 100 dur, now 0 carried) over ~2min online; " +
        "kit_* combined depleted 9x across 4 items (3x replaced) over ~6min online.",
    },
    {
      label: "partial inventory counts alone omit carried counts",
      extraFacts: { partialAssetCounts: new Map([["gauge", 8]]) },
      expected:
        "Durable depletion fact: gauge depleted 6x (replaced 14x) over ~3min online; " +
        "probe depleted 2x over ~1min online; " +
        "seal depleted 3x (replaced 1x, unit capacity 100 dur) over ~2min online; " +
        "kit_* combined depleted 9x across 4 items (3x replaced) over ~6min online.",
    },
    {
      label: "unobserved inventory omits carried counts",
      extraFacts: {},
      expected:
        "Durable depletion fact: gauge depleted 6x (replaced 14x) over ~3min online; " +
        "probe depleted 2x over ~1min online; " +
        "seal depleted 3x (replaced 1x, unit capacity 100 dur) over ~2min online; " +
        "kit_* combined depleted 9x across 4 items (3x replaced) over ~6min online.",
    },
  ];

  for (const tc of cases) {
    const facts: WorkspaceRuntimeFacts = { durableDepletionFacts: depletionFacts, ...tc.extraFacts };
    const splitLine = renderWorkingContextSplit(stage, undefined, facts).activeFocus
      .split("\n")
      .find((entry) => entry.startsWith("Durable depletion fact:"));
    const noActiveLine = mergeNoActiveWorkspaceFocus({}, undefined, facts).stateSummary
      ?.split("\n")
      .find((entry) => entry.startsWith("Durable depletion fact:"));
    assert.equal(splitLine, tc.expected, `${tc.label}: active stage`);
    assert.equal(noActiveLine, tc.expected, `${tc.label}: no active workspace`);
    assert.doesNotMatch(splitLine ?? "", /\b(?:should|must|recommend|craft|upgrade|instead)\b/i, tc.label);
  }
});

test("enriches strategic boundaries with storage distribution and more project findings", () => {
  const storageSummaryFact = "Storage distribution fact: 1 verified container(s), 0 unverified remembered container(s); " +
    "1 of 2 declared/tracked resources have 0 verified stored stock";
  const findings = Array.from({ length: 6 }, (_, index) => ({
    id: `wf_${index}`, statement: `Finding ${index + 1}`, kind: "extracted" as const, evidenceRefs: [], createdAt: 1,
  }));
  const project = workspaceOf({ workspaceId: "project", horizon: "project", findings });
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "project" });

  const projectOverview = renderWorkingContextOverview(project, undefined, { storageSummaryFact });
  assert.ok(projectOverview.split("\n").includes(storageSummaryFact), projectOverview);

  const activeOverview = renderWorkingContextOverview(stage, undefined, { parentProject: project, storageSummaryFact });
  assert.ok(!activeOverview.includes("Storage distribution fact:"), "an ordinary active stage is not strategic");

  const retrospective = renderWorkingContextOverview(stage, undefined,
    { parentProject: project, storageSummaryFact, isMacroRetrospective: true });
  assert.ok(retrospective.includes(storageSummaryFact));

  const gap = mergeNoActiveWorkspaceFocus({}, undefined,
    { parentProject: project, storageSummaryFact, approachLedgerFact: undefined });
  assert.ok(gap.stateSummary!.includes(storageSummaryFact));

  const activeHeader = renderWorkingContextSplit(stage, undefined, { parentProject: project }).body ?? "";
  assert.ok(activeHeader.includes("Finding 5") && activeHeader.includes("Finding 6"), activeHeader);
  assert.ok(!activeHeader.includes("Finding 4"), "active-stage headers keep the two newest findings");

  const strategicBody = mergeNoActiveWorkspaceFocus({}, undefined, { parentProject: project }).stateBody ?? "";
  assert.ok(strategicBody.includes("Finding 2") && strategicBody.includes("Finding 6"), strategicBody);
  assert.ok(!strategicBody.includes("Finding 1"), "strategic boundaries show the five newest findings");

  const retrospectiveBody = renderWorkingContextSplit(stage, undefined,
    { parentProject: project, isMacroRetrospective: true }).body ?? "";
  assert.ok(retrospectiveBody.includes("Finding 2") && retrospectiveBody.includes("Finding 6"), retrospectiveBody);
  assert.ok(!retrospectiveBody.includes("Finding 1"));
});

test("renders cumulative space frontier envelope in exploration stages and macro retrospective only, and shows overrun budget in retrospective", () => {
  const project = workspaceOf({ workspaceId: "project", horizon: "project" });
  const envelope = {
    space: "overworld",
    origin: [0, 64, 0] as const,
    totalHorizontalSectors: 14,
    maxRadiusM: 197,
    bearings: [
      { octant: "-Z", maxRadiusM: 197, furthestPosition: [31, 68, -197] as const },
      { octant: "+X", maxRadiusM: 88, furthestPosition: [88, 47, 0] as const },
      { octant: "+Z", maxRadiusM: 55, furthestPosition: [0, 70, 55] as const },
      { octant: "-X", maxRadiusM: 44, furthestPosition: [-44, 76, 0] as const },
      { octant: "+X/-Z", maxRadiusM: 32, furthestPosition: [22, 65, -22] as const },
    ],
  };
  const expectedLine =
    "Space explored envelope (overworld, origin (0,64,0)): 14 horiz 16m sectors, max ~197m " +
    "[-Z: ~197m @(31,68,-197); +X: ~88m @(88,47,0); +Z: ~55m @(0,70,55); -X: ~44m @(-44,76,0); +1 octant; " +
    "least from origin (0,64,0): +X/+Z (<16m), -X/+Z (<16m), -X/-Z (<16m)].";

  const fullOctantEnvelope = {
    ...envelope,
    bearings: [
      ...envelope.bearings,
      { octant: "+X/+Z", maxRadiusM: 40, furthestPosition: [28, 64, 28] as const },
      { octant: "-X/+Z", maxRadiusM: 20, furthestPosition: [-14, 64, 14] as const },
      { octant: "-X/-Z", maxRadiusM: 28, furthestPosition: [-20, 64, -20] as const },
    ],
  };

  for (const [label, ws, facts, expected] of [
    [
      "exploration stage shows top 4 octants plus overflow and unvisited least-from-origin octants",
      workspaceOf({ horizon: "stage", goalKind: "exploration" }),
      { spaceFrontierEnvelope: envelope },
      expectedLine,
    ],
    [
      "all 8 octants visited surfaces the 2 smallest-radius octants from origin",
      workspaceOf({ horizon: "stage", goalKind: "exploration" }),
      { spaceFrontierEnvelope: fullOctantEnvelope },
      "Space explored envelope (overworld, origin (0,64,0)): 14 horiz 16m sectors, max ~197m " +
        "[-Z: ~197m @(31,68,-197); +X: ~88m @(88,47,0); +Z: ~55m @(0,70,55); -X: ~44m @(-44,76,0); +4 octants; " +
        "least from origin (0,64,0): -X/+Z (~20m), -X/-Z (~28m)].",
    ],
    [
      "local-only envelope reports local area only",
      workspaceOf({ horizon: "stage", goalKind: "exploration" }),
      { spaceFrontierEnvelope: { ...envelope, maxRadiusM: 10, bearings: [] } },
      "Space explored envelope (overworld, origin (0,64,0)): 14 horiz 16m sectors, max ~10m (local area only).",
    ],
    [
      "macro retrospective shows envelope even on gathering stage",
      workspaceOf({ horizon: "stage", goalKind: "gathering", parentWorkspaceId: "project" }),
      { parentProject: project, spaceFrontierEnvelope: envelope, isMacroRetrospective: true },
      expectedLine,
    ],
    [
      "ordinary gathering stage omits envelope",
      workspaceOf({ horizon: "stage", goalKind: "gathering" }),
      { spaceFrontierEnvelope: envelope },
      undefined,
    ],
    [
      "single-sector envelope stays hidden",
      workspaceOf({ horizon: "stage", goalKind: "exploration" }),
      { spaceFrontierEnvelope: { ...envelope, totalHorizontalSectors: 1 } },
      undefined,
    ],
    [
      "closed exploration stage omits envelope",
      workspaceOf({ horizon: "stage", goalKind: "exploration", lifecycle: "closed" }),
      { spaceFrontierEnvelope: envelope },
      undefined,
    ],
    [
      "combat stage with surveyed 0-new-sector retread surfaces envelope",
      workspaceOf({ horizon: "stage", goalKind: "combat" }),
      {
        stageWorkspaceId: "ws_1",
        stageRouteFacts: {
          cumulativePathM: 162,
          netDisplacementM: 28,
          maxFrontierRadiusM: 64,
          revisitedSectors: 5,
          unvisitedSectors: 0,
          knownCommuteM: 162,
          priorVisitedSectors: 8,
        },
        spaceFrontierEnvelope: envelope,
      },
      expectedLine,
    ],
    [
      "combat stage with inferred exploration activity surfaces envelope",
      workspaceOf({ horizon: "stage", goalKind: "combat" }),
      {
        stageWorkspaceId: "ws_1",
        inferredGoalKind: "exploration" as const,
        stageRouteFacts: {
          cumulativePathM: 48,
          netDisplacementM: 22,
          maxFrontierRadiusM: 36,
          revisitedSectors: 1,
        },
        spaceFrontierEnvelope: envelope,
      },
      expectedLine,
    ],
    [
      "general stage with cross-sector expansion surfaces envelope",
      workspaceOf({ horizon: "stage", goalKind: "general" }),
      {
        stageWorkspaceId: "ws_1",
        stageRouteFacts: {
          cumulativePathM: 88,
          netDisplacementM: 60,
          maxFrontierRadiusM: 72,
          revisitedSectors: 0,
          unvisitedSectors: 3,
          unvisitedHorizontalSectors: 3,
          priorVisitedSectors: 2,
        },
        spaceFrontierEnvelope: envelope,
      },
      expectedLine,
    ],
  ] as const) {
    const split = renderWorkingContextSplit(ws, undefined, facts);
    const focusLines = split.activeFocus.split("\n");
    const found = focusLines.find((line) => line.startsWith("Space explored envelope"));
    assert.equal(found, expected, label);
    assert.doesNotMatch(split.body ?? "", /Space explored envelope/, label);
  }

  // Non-exploration stages with macro route activity also surface route & stagnation facts
  // without leaking onto stationary local combat or gathering stages.
  const stagnation = {
    space: "sector_alpha",
    zeroNewSectorStages: 3,
    cumulativeKnownPathM: 240,
    totalVisitedSectors: 18,
  };
  for (const [label, ws, facts, expectedRoutePrefix, expectedFrontier] of [
    [
      "combat stage with surveyed retread emits route fact and focus stagnation",
      workspaceOf({ horizon: "stage", goalKind: "combat" }),
      {
        stageWorkspaceId: "ws_1",
        stageRouteFacts: {
          cumulativePathM: 162,
          netDisplacementM: 28,
          maxFrontierRadiusM: 64,
          revisitedSectors: 5,
          unvisitedSectors: 0,
          knownCommuteM: 162,
          priorVisitedSectors: 8,
        },
        spaceFrontierStagnation: stagnation,
      },
      "Exploration route fact: 0m in unvisited area (~162m travelled across 8 previously visited 16m sectors",
      true,
    ],
    [
      "gathering commute stage with surveyed retread notes 0m in unvisited area",
      workspaceOf({ horizon: "stage", goalKind: "gathering" }),
      {
        stageWorkspaceId: "ws_1",
        stageMovementExecutions: 2,
        stageMovementOnlineMs: 60_000,
        stageRouteFacts: {
          cumulativePathM: 120,
          netDisplacementM: 30,
          maxFrontierRadiusM: 52,
          revisitedSectors: 3,
          unvisitedSectors: 0,
          knownCommuteM: 120,
          priorVisitedSectors: 5,
        },
        spaceFrontierStagnation: stagnation,
      },
      "Gathering commute fact: ~1min across 2 movement executions in this stage (~120m travelled, furthest site ~52m from start, 0m in unvisited area).",
      true,
    ],
    [
      "local combat stage below retread threshold keeps route and stagnation hidden",
      workspaceOf({ horizon: "stage", goalKind: "combat" }),
      {
        stageWorkspaceId: "ws_1",
        stageRouteFacts: {
          cumulativePathM: 40,
          netDisplacementM: 10,
          maxFrontierRadiusM: 18,
          revisitedSectors: 1,
          unvisitedSectors: 0,
          knownCommuteM: 40,
          priorVisitedSectors: 2,
        },
        spaceFrontierStagnation: stagnation,
      },
      undefined,
      false,
    ],
  ] as const) {
    const split = renderWorkingContextSplit(ws, undefined, facts);
    const focusLines = split.activeFocus.split("\n");
    const routeLine = focusLines.find((line) => /^(?:Exploration route|Gathering commute) fact:/.test(line));
    if (expectedRoutePrefix === undefined) {
      assert.equal(routeLine, undefined, label);
    } else {
      assert.ok(routeLine?.startsWith(expectedRoutePrefix), `${label}: got ${routeLine}`);
    }
    const frontierLine = focusLines.find((line) => line.startsWith("Space frontier fact (sector_alpha):"));
    assert.equal(frontierLine !== undefined, expectedFrontier, label);
  }

  const overrunLedger: ApproachExpenditureLedgerFact = {
    projectWorkspaceId: "project",
    approachId: "app_3",
    expectedStages: 3,
    closedStagesWithoutMilestone: 8,
    stagesSinceLastRetrospective: 3,
    totalOnlineMs: 600_000,
    reworkAndUpkeepOnlineMs: 120_000,
    totalMovementOnlineMs: 60_000,
    totalKnownCommuteM: 200,
    detourCount: 0,
    setbackCount: 1,
    byGoalKind: {},
    topLosses: [],
  };
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "project" });
  const retroOverview = renderWorkingContextOverview(stage, undefined, {
    parentProject: project,
    approachLedgerFact: overrunLedger,
    isMacroRetrospective: true,
  });
  assert.match(retroOverview, /- Approach ledger \(app_3\): 8 closed stages \(est <=3\) without milestone progress/);
  const normalOverview = renderWorkingContextOverview(stage, undefined, {
    parentProject: project,
    approachLedgerFact: overrunLedger,
  });
  assert.match(normalOverview, /- Approach ledger \(app_3\): 8 closed stages without milestone progress/);
});

test("protects progress facts and recent findings from focus truncation and reports revisited commute share on high churn", () => {
  const stage = workspaceOf({
    horizon: "stage",
    goalKind: "exploration",
    unfinishedRevisions: 5,
    currentMethod: "Survey the eastern ridge before switching plans.",
    checklist: [
      { id: "chk_active", text: "Explore eastern ridge", status: "active", updatedAt: 10 },
      { id: "chk_blocked", text: "Probe lower tunnel", status: "blocked", note: "16m solid rock", updatedAt: 9 },
    ],
    findings: [
      { id: "f1", kind: "extracted", statement: "Earlier test reading at north sector.", evidenceRefs: [], createdAt: 1 },
      { id: "f2", kind: "extracted", statement: "Lower tunnel probed 16m with no opening observed.", evidenceRefs: [], createdAt: 2 },
      { id: "f3", kind: "extracted", statement: "Eastern crossing blocked by wide water channel.", evidenceRefs: [], createdAt: 3 },
    ],
    anchors: Array.from({ length: 6 }, (_, i) => ({
      id: `a${i}`,
      label: `Checkpoint ${i}`,
      location: `overworld @ (${i * 20}, 64, 0)`,
      createdAt: 1,
      note: "Long recorded route detail to push focus over maxOverviewChars. ".repeat(6),
    })),
  });
  const facts: WorkspaceRuntimeFacts = {
    runsSinceLastProgress: 120,
    onlineNowMs: 1_800_000,
    stageRouteFacts: {
      cumulativePathM: 1_000,
      knownCommuteM: 750,
      unvisitedPathM: 250,
      unvisitedSectors: 4,
      priorVisitedSectors: 15,
      netDisplacementM: 40,
      maxFrontierRadiusM: 80,
      revisitedSectors: 9,
    },
  };
  const { activeFocus } = renderWorkingContextSplit(
    stage,
    { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 900 },
    facts
  );
  assert.match(activeFocus, /Plan stability fact: 5 unfinished goal\/checklist revision\(s\) since last completed item \(75% of stage travel in revisited sectors\)/);
  assert.match(activeFocus, /Progress fact: 120 run\(s\).*1 blocked/);
  assert.match(activeFocus, /Recent findings: Eastern crossing blocked by wide water channel\. \| Lower tunnel probed 16m with no opening observed\./);
  assert.match(activeFocus, /workspace overview truncated/);

  // Negative case: without plan churn (<2 unfinished revisions) or blocked items,
  // Recent findings is omitted from focus and Progress fact does not claim protected budget.
  const calmStage = workspaceOf({
    horizon: "stage",
    goalKind: "exploration",
    unfinishedRevisions: 1,
    currentMethod: "Survey the eastern ridge steadily.",
    checklist: [
      { id: "chk_active", text: "Explore eastern ridge", status: "active", updatedAt: 10 },
    ],
    findings: stage.findings,
    anchors: stage.anchors,
  });
  const { activeFocus: calmFocus } = renderWorkingContextSplit(
    calmStage,
    { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 500 },
    facts
  );
  assert.doesNotMatch(calmFocus, /Recent findings:/);
  assert.doesNotMatch(calmFocus, /Plan stability fact:/);
  assert.match(calmFocus, /Current method: Survey the eastern ridge steadily\./);
  assert.doesNotMatch(calmFocus, /Progress fact:/);
});

test("Setback fact surfaces stage setbacks since last progress and stays protected under tight focus limits", () => {
  const openStage = workspaceOf({
    workspaceId: "ws_cave",
    horizon: "stage",
    goalKind: "exploration",
    currentMethod: "Descend southern cave with torches.",
    checklist: [
      { id: "chk_1", text: "Light lower gallery", status: "active", updatedAt: 10 },
    ],
    anchors: Array.from({ length: 6 }, (_, i) => ({
      id: `anc_${i}`,
      label: `checkpoint_${i}`,
      location: `(${i * 15}, 42, ${-i * 10})`,
      note: "Long anchor note consuming focus budget ahead of method and setback facts",
      createdAt: i,
    })),
  });
  const longSummary = `[overworld] player died at (12,41,-8) ${"x".repeat(120)}`;
  const cases = [
    {
      label: "open stage with setback and long summary truncates summary at 100 chars",
      workspace: openStage,
      facts: {
        stageWorkspaceId: "ws_cave",
        setbacksSinceProgress: 2,
        lastSetbackSummary: longSummary,
      } satisfies WorkspaceRuntimeFacts,
      expected: `Setback fact: 2 severe setback(s) since last checklist/milestone completion (latest: ${longSummary.slice(0, 100)}...).`,
    },
    {
      label: "open stage with whitespace-only summary omits latest parenthetical",
      workspace: openStage,
      facts: {
        stageWorkspaceId: "ws_cave",
        setbacksSinceProgress: 1,
        lastSetbackSummary: "   ",
      } satisfies WorkspaceRuntimeFacts,
      expected: "Setback fact: 1 severe setback(s) since last checklist/milestone completion.",
    },
    {
      label: "zero setbacks omits Setback fact",
      workspace: openStage,
      facts: { stageWorkspaceId: "ws_cave", setbacksSinceProgress: 0 } satisfies WorkspaceRuntimeFacts,
      expected: undefined,
    },
    {
      label: "mismatched stageWorkspaceId omits Setback fact",
      workspace: openStage,
      facts: { stageWorkspaceId: "ws_other", setbacksSinceProgress: 3, lastSetbackSummary: "ambush" } satisfies WorkspaceRuntimeFacts,
      expected: undefined,
    },
    {
      label: "completed checklist omits Setback fact",
      workspace: workspaceOf({
        ...openStage,
        checklist: [{ id: "chk_1", text: "Light lower gallery", status: "done", updatedAt: 20 }],
      }),
      facts: { stageWorkspaceId: "ws_cave", setbacksSinceProgress: 1, lastSetbackSummary: "ambush" } satisfies WorkspaceRuntimeFacts,
      expected: undefined,
    },
    {
      label: "project workspace omits stage Setback fact",
      workspace: workspaceOf({
        workspaceId: "ws_proj",
        horizon: "project",
        milestones: [{ id: "m1", title: "Reach stronghold", status: "pending", updatedAt: 10 }],
      }),
      facts: { stageWorkspaceId: "ws_proj", setbacksSinceProgress: 2, lastSetbackSummary: "ambush" } satisfies WorkspaceRuntimeFacts,
      expected: undefined,
    },
    {
      label: "suspended stage omits Setback fact",
      workspace: workspaceOf({ ...openStage, lifecycle: "suspended" }),
      facts: { stageWorkspaceId: "ws_cave", setbacksSinceProgress: 1, lastSetbackSummary: "ambush" } satisfies WorkspaceRuntimeFacts,
      expected: undefined,
    },
  ] as const;

  for (const tc of cases) {
    const overview = renderWorkingContextOverview(tc.workspace, DEFAULT_WORKING_CONTEXT_LIMITS, tc.facts);
    const line = overview.split("\n").find((l) => l.startsWith("Setback fact:"));
    assert.equal(line, tc.expected, tc.label);
  }

  // Protected under tight split-focus budget alongside Current method.
  const { activeFocus } = renderWorkingContextSplit(
    openStage,
    { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 520 },
    {
      stageWorkspaceId: "ws_cave",
      setbacksSinceProgress: 1,
      lastSetbackSummary: "[overworld] fatal blast at (12,41,-8); light=0/15",
    }
  );
  assert.match(activeFocus, /Current method: Descend southern cave with torches\./);
  assert.match(activeFocus, /Setback fact: 1 severe setback\(s\) since last checklist\/milestone completion \(latest: \[overworld\] fatal blast at \(12,41,-8\); light=0\/15\)\./);
  assert.match(activeFocus, /workspace overview truncated/);
});

test("metric stockout and macro retrospectives surface consumption rate, recurring resupply, and cultivation capacity across non-resupply stages", () => {
  const combatStage = workspaceOf({
    workspaceId: "ws_combat",
    horizon: "stage",
    goalKind: "combat",
    goal: "Clear underground tunnel",
    checklist: [{ id: "c1", text: "Clear mobs", status: "pending", updatedAt: 1 }],
  });
  const baseFacts: WorkspaceRuntimeFacts = {
    cultivatedPlotFact: "Cultivated plot fact: space total 14 substrate cells across 1 plot (farm_north:14).",
    recurringResupplyFacts: [{ resource: "food", stageCount: 4, quantities: [16, 20, 20, 16] }],
  };
  const cases = [
    {
      label: "normal combat stage with stocked metric stays quiet",
      facts: {
        ...baseFacts,
        sessionBurnRates: [{ resource: "food", kind: "metric" as const, unit: "foodPts", consumed: 18, onlineWindowMs: 1_200_000, remainingCarried: 20 }],
      },
      expectConsumption: false,
      expectResupply: false,
      expectCultivation: false,
    },
    {
      label: "combat stage with metric stockout (0 carried) surfaces rate, recurring resupply, and plot capacity",
      facts: {
        ...baseFacts,
        sessionBurnRates: [{ resource: "food", kind: "metric" as const, unit: "foodPts", consumed: 18, onlineWindowMs: 1_200_000, remainingCarried: 0 }],
      },
      expectConsumption: true,
      expectResupply: true,
      expectCultivation: true,
      expectRecentPattern: /Recent consumption fact: food ~9 foodPts\/10min online \(0 foodPts carried\)\./,
    },
    {
      label: "short (<2min) post-restart stockout window reports raw observed consumption without /10min extrapolation",
      facts: {
        ...baseFacts,
        sessionBurnRates: [{ resource: "food", kind: "metric" as const, unit: "foodPts", consumed: 5, onlineWindowMs: 17_000, remainingCarried: 0 }],
      },
      expectConsumption: true,
      expectResupply: true,
      expectCultivation: true,
      expectRecentPattern: /Recent consumption fact: food -5 foodPts over ~17sec online \(0 foodPts carried\)\./,
    },
    {
      label: "macro retrospective on combat stage surfaces rate, recurring resupply, and plot capacity even while stocked",
      facts: {
        ...baseFacts,
        isMacroRetrospective: true,
        sessionBurnRates: [{ resource: "food", kind: "metric" as const, unit: "foodPts", consumed: 18, onlineWindowMs: 1_200_000, remainingCarried: 12 }],
      },
      expectConsumption: true,
      expectResupply: true,
      expectCultivation: true,
      expectRecentPattern: /Recent consumption fact: food ~9 foodPts\/10min online\./,
    },
  ] as const;

  for (const row of cases) {
    const { body, activeFocus } = renderWorkingContextSplit(combatStage, undefined, row.facts);
    assert.equal(activeFocus.includes("Recent consumption fact:"), row.expectConsumption, `${row.label}: consumption`);
    assert.equal(activeFocus.includes("Recurring resupply fact:"), row.expectResupply, `${row.label}: resupply`);
    assert.equal(activeFocus.includes("Cultivated plot fact:"), row.expectCultivation, `${row.label}: cultivation`);
    assert.ok(!(body ?? "").includes("Recurring resupply fact:"), `${row.label}: volatile stockout must not churn cached body`);
    if ("expectRecentPattern" in row) {
      assert.match(activeFocus, row.expectRecentPattern, row.label);
    }
  }
});

test("fast tactical turns decouple cross-stage approach ledger, rework, and early duration pressure", () => {
  const parentProject = workspaceOf({
    workspaceId: "ws_proj",
    horizon: "project",
    goal: "Complete long-horizon mission",
    approach: { id: "app_1", summary: "Build sustainable reserves first", declaredAt: 1 },
  });
  const baseStage = workspaceOf({
    workspaceId: "ws_stage",
    horizon: "stage",
    goalKind: "construction",
    parentWorkspaceId: "ws_proj",
    goal: "Build 9x9 irrigated plot",
    checklist: [{ id: "chk_1", text: "Level and edge site", status: "active", updatedAt: 1 }],
  });
  const ledgerFact = {
    projectWorkspaceId: "ws_proj",
    approachId: "app_1",
    closedStagesWithoutMilestone: 33,
    stagesSinceLastRetrospective: 8,
    totalOnlineMs: 860 * 60_000,
    reworkAndUpkeepOnlineMs: 471 * 60_000,
    totalMovementOnlineMs: 120 * 60_000,
    totalKnownCommuteM: 38_470,
    detourCount: 2,
    setbackCount: 43,
    byGoalKind: {},
    topLosses: [],
  };
  const reworkFact = {
    resupplyStagesSinceParentMilestone: 4,
    resupplyOnlineMs: 360_000,
  };
  const cases = [
    {
      label: "fast active construction stage (<10m, <12 stalled runs) suppresses macro ledger, rework, and duration",
      workspace: baseStage,
      facts: {
        parentProject,
        reasoningMode: "fast" as const,
        approachLedgerFact: ledgerFact,
        projectReworkFact: reworkFact,
        stageWorkspaceId: "ws_stage",
        stageOnlineMs: 8 * 60_000,
        stageRuns: 16,
        runsSinceLastProgress: 4,
      },
      expectLedger: false,
      expectRework: false,
      expectDuration: false,
    },
    {
      label: "fast active stage >=10min surfaces stage duration but still suppresses cross-stage approach ledger",
      workspace: baseStage,
      facts: {
        parentProject,
        reasoningMode: "fast" as const,
        approachLedgerFact: ledgerFact,
        projectReworkFact: reworkFact,
        stageWorkspaceId: "ws_stage",
        stageOnlineMs: 12 * 60_000,
        stageRuns: 20,
        runsSinceLastProgress: 4,
      },
      expectLedger: false,
      expectRework: false,
      expectDuration: true,
    },
    {
      label: "deliberate turn on active stage restores approach ledger and stage duration",
      workspace: { ...baseStage, goalKind: "gathering" as const },
      facts: {
        parentProject,
        reasoningMode: "deliberate" as const,
        approachLedgerFact: ledgerFact,
        projectReworkFact: reworkFact,
        stageWorkspaceId: "ws_stage",
        stageOnlineMs: 8 * 60_000,
        stageRuns: 16,
        runsSinceLastProgress: 4,
      },
      expectLedger: true,
      expectRework: true,
      expectDuration: true,
    },
    {
      label: "fast turn with all checklist items completed restores macro ledger at stage boundary",
      workspace: {
        ...baseStage,
        checklist: [{ id: "chk_1", text: "Level and edge site", status: "done" as const, updatedAt: 2 }],
      } as WorkingContext,
      facts: {
        parentProject,
        reasoningMode: "fast" as const,
        approachLedgerFact: ledgerFact,
        projectReworkFact: reworkFact,
        stageWorkspaceId: "ws_stage",
        stageOnlineMs: 8 * 60_000,
        stageRuns: 16,
      },
      expectLedger: true,
      expectRework: true,
      expectDuration: true,
    },
  ] as const;

  for (const row of cases) {
    const split = renderWorkingContextSplit(row.workspace, undefined, row.facts);
    const combined = [split.body ?? "", split.activeFocus].join("\n");
    assert.equal(combined.includes("Approach ledger"), row.expectLedger, `${row.label}: ledger`);
    assert.equal(combined.includes("Project rework fact:"), row.expectRework, `${row.label}: rework`);
    assert.equal(combined.includes("Stage duration fact:"), row.expectDuration, `${row.label}: duration`);
  }
});

test("project anchors stay out of active stages, deprioritize foreign spaces, and omit bogus cross-space distances", () => {
  const parentProject = workspaceOf({
    workspaceId: "ws_proj",
    horizon: "project",
    goal: "Multi-realm mission",
    anchors: [
      { id: "anc_1", label: "Base bench", location: "(91,81,45)", createdAt: 1 },
      { id: "anc_5", label: "Swamp water", location: "(45,62,-1)", createdAt: 2 },
      { id: "anc_12", label: "Deep stair", location: "(142,16,88)", createdAt: 3 },
      { id: "anc_13", label: "North exit", location: "91,75,52", space: "overworld", createdAt: 4 },
      { id: "anc_14", label: "Nether gatehouse", location: "(10,78,-12)", space: "the_nether", createdAt: 5 },
      { id: "anc_15", label: "Old north frontier", location: "(10,82,-207)", space: "the_nether", createdAt: 6 },
      { id: "anc_17", label: "Base torches", location: "(95,80,46)", createdAt: 7 },
    ],
  });
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "ws_proj", goal: "Build farm" });

  const activeSplit = renderWorkingContextSplit(stage, undefined, {
    parentProject,
    currentSpace: "overworld",
    currentPosition: [91, 81, 45],
  });
  assert.doesNotMatch(activeSplit.body ?? "", /Project anchors:/);
  assert.doesNotMatch(activeSplit.activeFocus, /Project anchors:/);

  const overworldIdle = mergeNoActiveWorkspaceFocus({}, undefined, {
    parentProject,
    currentSpace: "overworld",
    currentPosition: [91, 81, 45],
  });
  const owAnchorLine = overworldIdle.stateBody?.split("\n").find((l) => l.startsWith("- Project anchors:"));
  assert.ok(owAnchorLine, overworldIdle.stateBody);
  assert.ok(owAnchorLine.includes("anc_13"), "overworld anchor selected first");
  assert.ok(!owAnchorLine.includes("anc_14") && !owAnchorLine.includes("anc_15"),
    `foreign the_nether anchors must not displace unscoped overworld anchors: ${owAnchorLine}`);

  const netherRetro = renderWorkingContextSplit(stage, undefined, {
    parentProject,
    isMacroRetrospective: true,
    currentSpace: "the_nether",
    currentPosition: [11, 78, -10],
  });
  const netherAnchorFocus = netherRetro.activeFocus.split("\n").find((l) => l.startsWith("Project anchors:"));
  assert.ok(netherAnchorFocus, netherRetro.activeFocus);
  assert.match(netherAnchorFocus, /anc_14 \(Nether gatehouse\) \[~2m/);
  assert.doesNotMatch(netherAnchorFocus, /anc_17(?: \([^)]+\))? \[~\d+m/,
    `unscoped anchor must not fabricate a nether distance in a multi-space pool: ${netherAnchorFocus}`);
});

test("renders cross-approach projectSinceLastMilestone continuity even at zero closed stages and surfaces long-window durable depletion in retrospective focus", () => {
  const parentProject = workspaceOf({ workspaceId: "ws_proj", horizon: "project", goal: "Long goal" });
  const stage = workspaceOf({ horizon: "stage", parentWorkspaceId: "ws_proj", goalKind: "exploration" });
  const limits = { ...DEFAULT_WORKING_CONTEXT_LIMITS, maxOverviewChars: 4_000 };

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly fact: ApproachExpenditureLedgerFact;
    readonly expectedSnippets: readonly string[];
  }> = [
    {
      label: "brand-new approach with 0 closed stages preserves cross-approach cumulative totals",
      fact: {
        projectWorkspaceId: "ws_proj",
        approachId: "app_18",
        closedStagesWithoutMilestone: 0,
        stagesSinceLastRetrospective: 0,
        totalOnlineMs: 120_000,
        reworkAndUpkeepOnlineMs: 0,
        totalMovementOnlineMs: 0,
        totalKnownCommuteM: 0,
        detourCount: 0,
        setbackCount: 0,
        byGoalKind: {},
        topLosses: [],
        projectSinceLastMilestone: {
          onlineMs: 7_200_000,
          approachSwitches: 4,
          setbacks: 9,
          stagesInterruptedBySetback: 5,
          closedStages: 14,
          reworkOnlineMs: 3_300_000,
        },
      },
      expectedSnippets: [
        "- Approach ledger (app_18): 0 closed stages in current approach; since last milestone:",
        "~120min online",
        "14 closed stages",
        "~55min rework/upkeep",
        "4 approach switches",
        "9 setbacks",
      ],
    },
    {
      label: "active approach with closed stages appends cross-approach totals before top losses",
      fact: {
        projectWorkspaceId: "ws_proj",
        approachId: "app_3",
        closedStagesWithoutMilestone: 2,
        stagesSinceLastRetrospective: 2,
        totalOnlineMs: 600_000,
        reworkAndUpkeepOnlineMs: 180_000,
        totalMovementOnlineMs: 0,
        totalKnownCommuteM: 0,
        detourCount: 0,
        setbackCount: 1,
        byGoalKind: {},
        topLosses: [{ resource: "tool", kind: "durability", totalConsumed: 80, meanPerStage: 40 }],
        projectSinceLastMilestone: {
          onlineMs: 3_600_000,
          approachSwitches: 2,
          setbacks: 5,
          stagesInterruptedBySetback: 3,
          closedStages: 8,
          reworkOnlineMs: 1_200_000,
        },
      },
      expectedSnippets: [
        "2 closed stages without milestone progress",
        "; since last milestone: ~60min online, 8 closed stages, ~20min rework/upkeep, 2 approach switches, 5 setbacks",
        ", losses: tool -80 dur",
      ],
    },
  ];

  for (const tc of cases) {
    const view = renderWorkingContextSplit(stage, limits, {
      parentProject,
      approachLedgerFact: tc.fact,
    });
    const line = view.activeFocus.split("\n").find((row) => row.startsWith("- Approach ledger"));
    assert.ok(line, `${tc.label}: missing Approach ledger line`);
    for (const snippet of tc.expectedSnippets) {
      assert.ok(line.includes(snippet), `${tc.label}: expected "${snippet}" in "${line}"`);
    }
    assert.doesNotMatch(line, /\b(?:should|must|recommend|craft|upgrade|instead)\b/i, tc.label);
  }

  // Long-lived (>=10min) durable depletion stays cached in body on normal turns but surfaces directly
  // in activeFocus on macro_retrospective turns.
  const longDepletion = [{ resource: "gear", depletedCount: 6, replacedCount: 6, unitMaxDurability: 200, onlineWindowMs: 3_600_000 }];
  const gatherStage = workspaceOf({ horizon: "stage", parentWorkspaceId: "ws_proj", goalKind: "gathering" });
  const normalSplit = renderWorkingContextSplit(gatherStage, limits, {
    parentProject,
    durableDepletionFacts: longDepletion,
  });
  assert.match(normalSplit.body ?? "", /Durable depletion fact: gear depleted 6x/);
  assert.doesNotMatch(normalSplit.activeFocus, /Durable depletion fact:/);

  const retroSplit = renderWorkingContextSplit(gatherStage, limits, {
    parentProject,
    durableDepletionFacts: longDepletion,
    isMacroRetrospective: true,
  });
  assert.match(retroSplit.activeFocus, /Durable depletion fact: gear depleted 6x \(replaced 6x, unit capacity 200 dur\) over ~60min online\./);
  assert.doesNotMatch(retroSplit.body ?? "", /Durable depletion fact:/);
});

test("open agenda ages render during next-stage planning and macro_retrospective while keeping active-stage body cache-stable", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const now = 100 * HOUR;
  const parentProject = workspaceOf({ workspaceId: "ws_proj", horizon: "project", goal: "Complete expedition" });
  const activeStage = workspaceOf({
    workspaceId: "ws_stage",
    horizon: "stage",
    parentWorkspaceId: "ws_proj",
    goal: "Scout route",
    checklist: [{ id: "chk_1", text: "Check frontier", status: "active", updatedAt: now - 5 * MIN }],
  });
  const openAgendas = [
    { id: "ag_fresh", kind: "goal" as const, horizon: "soon" as const, status: "open" as const, text: "Fresh item", attempts: 0, updatedAt: now - 10 * MIN },
    { id: "ag_mins", kind: "goal" as const, horizon: "soon" as const, status: "open" as const, text: "Minutes old", attempts: 0, updatedAt: now - 45 * MIN },
    { id: "ag_hours", kind: "idea" as const, horizon: "soon" as const, status: "open" as const, text: "Hours old", attempts: 0, updatedAt: now - 3 * HOUR },
    { id: "ag_days", kind: "question" as const, horizon: "later" as const, status: "open" as const, text: "Days old", attempts: 0, updatedAt: now - 26 * HOUR },
  ];

  const gap = mergeNoActiveWorkspaceFocus(
    { activeTaskIds: [] },
    undefined,
    { parentProject, openAgendas, openAgendaCount: 4, maxOpenAgendas: 12, now },
  );
  for (const [label, expected] of [
    ["fresh (<15m) omits age", "- ag_fresh [goal, soon]: Fresh item"],
    ["minutes bucket", "- ag_mins [goal, soon, age 45m]: Minutes old"],
    ["hours bucket", "- ag_hours [idea, soon, age 3h]: Hours old"],
    ["days bucket", "- ag_days [question, later, age 1d]: Days old"],
  ] as const) {
    assert.ok(gap.stateBody?.includes(expected), `${label}: expected "${expected}" in:\n${gap.stateBody}`);
  }

  // Normal active-stage cached body omits minute-ticking age for prompt-cache stability.
  const activeSplit = renderWorkingContextSplit(activeStage, undefined, {
    parentProject,
    openAgendas,
    openAgendaCount: 4,
    maxOpenAgendas: 12,
    now,
  });
  assert.doesNotMatch(activeSplit.body ?? "", /, age \d+[mhd]\]/, "active-stage cached body stays age-free");

  // Macro retrospective surfaces ages so stale agenda items can be audited.
  const retroSplit = renderWorkingContextSplit(activeStage, undefined, {
    parentProject,
    openAgendas,
    openAgendaCount: 4,
    maxOpenAgendas: 12,
    now,
    isMacroRetrospective: true,
  });
  assert.ok(retroSplit.body?.includes("- ag_hours [idea, soon, age 3h]: Hours old"));
});

test("stage duration, gathering commute, and cache-safe pre-stage agenda tags disambiguate multi-step and multi-space scopes", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const now = 100 * HOUR;
  const multiStepStage = workspaceOf({
    workspaceId: "ws_multi",
    horizon: "stage",
    goalKind: "gathering",
    createdAt: now - 62 * MIN,
    lastProgressAt: now - 12 * MIN,
    checklist: [
      { id: "chk_1", text: "Prepare rations", status: "done", updatedAt: now - 25 * MIN },
      { id: "chk_2", text: "Repair chestplate", status: "done", updatedAt: now - 12 * MIN },
      { id: "chk_3", text: "Scout lower realm", status: "active", updatedAt: now - 12 * MIN },
      { id: "chk_4", text: "Return and review", status: "pending", updatedAt: now - 62 * MIN },
    ],
  });
  const singleStepStage = workspaceOf({
    workspaceId: "ws_single",
    horizon: "stage",
    goalKind: "gathering",
    createdAt: now - 15 * MIN,
    lastProgressAt: now - 15 * MIN,
    checklist: [{ id: "chk_1", text: "Gather iron", status: "active", updatedAt: now - 15 * MIN }],
  });
  const route = { cumulativePathM: 94, netDisplacementM: 48, maxFrontierRadiusM: 53, revisitedSectors: 1 };

  const durationCases = [
    {
      label: "multi-step + multi-space stage surfaces both since-completed and current-space durations",
      stage: multiStepStage,
      facts: {
        stageWorkspaceId: multiStepStage.workspaceId,
        stageOnlineMs: 62 * MIN,
        stageRuns: 114,
        onlineNowMs: now,
        stageSpaceOnlineMs: 2 * MIN,
        currentSpace: "the_nether",
        stageMovementExecutions: 65,
        stageMovementOnlineMs: 13 * MIN,
        stageRouteFacts: route,
      },
      expectedDuration:
        "Stage duration fact: ~62min online across 114 runs with tool activity in this workspace (~12min since last completed item; ~2min in the_nether).",
      expectedCommute:
        "Gathering commute fact: ~13min across 65 movement executions in this stage (~94m travelled in the_nether, furthest site ~53m from start).",
    },
    {
      label: "sub-minute progress and sub-minute space entry render <1min qualifiers cleanly",
      stage: multiStepStage,
      facts: {
        stageWorkspaceId: multiStepStage.workspaceId,
        stageOnlineMs: 10 * MIN,
        stageRuns: 20,
        onlineNowMs: now - 12 * MIN + 25_000,
        stageSpaceOnlineMs: 18_000,
        currentSpace: "the_nether",
        stageMovementExecutions: 4,
        stageMovementOnlineMs: 60_000,
        stageRouteFacts: { ...route, space: "lower_zone" },
      },
      expectedDuration:
        "Stage duration fact: ~10min online across 20 runs with tool activity in this workspace (<1min since last completed item; <1min in lower_zone).",
      expectedCommute:
        "Gathering commute fact: ~1min across 4 movement executions in this stage (~94m travelled in lower_zone, furthest site ~53m from start).",
    },
    {
      label: "multi-step single-space stage omits redundant space clause",
      stage: multiStepStage,
      facts: {
        stageWorkspaceId: multiStepStage.workspaceId,
        stageOnlineMs: 62 * MIN,
        stageRuns: 114,
        onlineNowMs: now,
        stageSpaceOnlineMs: 62 * MIN,
        currentSpace: "overworld",
      },
      expectedDuration:
        "Stage duration fact: ~62min online across 114 runs with tool activity in this workspace (~12min since last completed item).",
      expectedCommute: undefined,
    },
    {
      label: "single-step multi-space stage shows only current-space clause",
      stage: singleStepStage,
      facts: {
        stageWorkspaceId: singleStepStage.workspaceId,
        stageOnlineMs: 15 * MIN,
        stageRuns: 10,
        onlineNowMs: now,
        stageSpaceOnlineMs: 2 * MIN,
        currentSpace: "the_nether",
      },
      expectedDuration:
        "Stage duration fact: ~15min online across 10 runs with tool activity in this workspace (~2min in the_nether).",
      expectedCommute: undefined,
    },
    {
      label: "single-step single-space stage stays concise without extra parenthetical",
      stage: singleStepStage,
      facts: {
        stageWorkspaceId: singleStepStage.workspaceId,
        stageOnlineMs: 15 * MIN,
        stageRuns: 10,
        onlineNowMs: now,
        stageSpaceOnlineMs: 15 * MIN,
        currentSpace: "overworld",
      },
      expectedDuration:
        "Stage duration fact: ~15min online across 10 runs with tool activity in this workspace.",
      expectedCommute: undefined,
    },
  ] as const;

  for (const row of durationCases) {
    const view = renderWorkingContextSplit(row.stage, undefined, row.facts);
    const durationLine = view.activeFocus.split("\n").find((line) => line.startsWith("Stage duration fact:"));
    const commuteLine = view.activeFocus.split("\n").find((line) => line.startsWith("Gathering commute fact:"));
    assert.equal(durationLine, row.expectedDuration, `${row.label}: duration`);
    assert.equal(commuteLine, row.expectedCommute, `${row.label}: commute`);
  }

  // Cache-safe pre-stage agenda tags: depend only on stage.createdAt - item.updatedAt, never live `now`.
  const stageCreatedAt = 100 * HOUR;
  const stageWithOldAgendas = workspaceOf({
    workspaceId: "ws_agenda_cache",
    horizon: "stage",
    createdAt: stageCreatedAt,
    checklist: [{ id: "chk_1", text: "Advance objective", status: "active", updatedAt: stageCreatedAt }],
  });
  const openAgendas = [
    { id: "ag_day", kind: "goal" as const, horizon: "soon" as const, status: "open" as const, text: "Day-old item", attempts: 0, updatedAt: stageCreatedAt - 26 * HOUR },
    { id: "ag_old", kind: "goal" as const, horizon: "soon" as const, status: "open" as const, text: "Two-hour stale snapshot", attempts: 0, updatedAt: stageCreatedAt - (2 * HOUR + 26 * MIN) },
    { id: "ag_pre_min", kind: "idea" as const, horizon: "later" as const, status: "open" as const, text: "Pre-stage minutes", attempts: 0, updatedAt: stageCreatedAt - 24 * MIN },
    { id: "ag_near", kind: "idea" as const, horizon: "later" as const, status: "open" as const, text: "Just before stage", attempts: 0, updatedAt: stageCreatedAt - 5 * MIN },
    { id: "ag_in_stage", kind: "goal" as const, horizon: "soon" as const, status: "open" as const, text: "Recorded during stage", attempts: 0, updatedAt: stageCreatedAt + 10 * MIN },
  ];
  const t1 = renderWorkingContextSplit(stageWithOldAgendas, undefined, {
    openAgendas,
    openAgendaCount: openAgendas.length,
    maxOpenAgendas: 12,
    now: stageCreatedAt + 15 * MIN,
  });
  const t2 = renderWorkingContextSplit(stageWithOldAgendas, undefined, {
    openAgendas,
    openAgendaCount: openAgendas.length,
    maxOpenAgendas: 12,
    now: stageCreatedAt + 3 * HOUR,
  });
  assert.equal(t2.body, t1.body, "cached body must stay byte-identical as wall-clock now advances");
  for (const [label, expected] of [
    ["day pre-stage bucket", "- ag_day [goal, soon, pre-stage 1d]: Day-old item"],
    ["hour pre-stage bucket", "- ag_old [goal, soon, pre-stage 2h]: Two-hour stale snapshot"],
    ["minute pre-stage bucket", "- ag_pre_min [idea, later, pre-stage 24m]: Pre-stage minutes"],
    ["<15m before stage omits tag", "- ag_near [idea, later]: Just before stage"],
    ["in-stage update omits tag", "- ag_in_stage [goal, soon]: Recorded during stage"],
  ] as const) {
    assert.ok(t1.body?.includes(expected), `${label}: expected "${expected}" in:\n${t1.body}`);
  }
  assert.doesNotMatch(t1.body ?? "", /, age \d+[mhd]\]/, "active-stage body never mixes live age into cached prefix");
});

test("supports metric displayLabel, horizontalBearingLabels, open split headers, and word-boundary overview truncation", () => {
  // 1. displayLabel on ResourceMetricDefinition renders human-readable label and resolves both key & displayLabel
  const catalog = {
    hunger: {
      displayLabel: "food_reserve",
      unit: "foodPts",
      perUnit: { ration: 5 },
    },
  };
  assert.equal(resolveResourceMetric("hunger", catalog)?.key, "hunger");
  assert.equal(resolveResourceMetric("food_reserve", catalog)?.key, "hunger");
  const needView = renderWorkingContextSplit(
    workspaceOf({ goalKind: "exploration", needs: [{ resource: "hunger", quantity: 20 }] }),
    undefined,
    { resourceMetrics: catalog, assetCounts: new Map([["ration", 2]]) },
  );
  assert.match(needView.activeFocus, /food_reserve 10\/20 foodPts \[short 10 foodPts\]/);
  assert.match(needView.activeFocus, /Carried supplies & gear fact \(observed\):.*food_reserve 10 foodPts/);

  // 2. horizontalBearingLabels maps octants in anchor tags and frontier envelope
  const compass = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
  const bearingView = renderWorkingContextSplit(
    workspaceOf({
      goalKind: "exploration",
      anchors: [{ id: "a_n", label: "North tower", location: "(0, 64, -40)", createdAt: 1 }],
    }),
    undefined,
    {
      currentPosition: [0, 64, 0],
      horizontalBearingLabels: compass,
      spaceFrontierEnvelope: {
        space: "surface",
        origin: [0, 64, 0],
        totalHorizontalSectors: 3,
        maxRadiusM: 48,
        bearings: [{ octant: "-Z", maxRadiusM: 48, furthestPosition: [0, 64, -48] }],
      },
    },
  );
  assert.match(bearingView.activeFocus, /\[~40m N, dx=0, dy=0, dz=-40\]/);
  assert.match(bearingView.activeFocus, /\[N: ~48m @\(0,64,-48\); least from origin \(0,64,0\): NE \(<16m\), E \(<16m\), SE \(<16m\)\]/);

  // 3. Split focus emits Open milestones / Open checklist headers without duplicating cached body headers
  const split = renderWorkingContextSplit(workspaceOf({
    milestones: [
      { id: "m_done", title: "Done M", status: "done", updatedAt: 1 },
      { id: "m_open", title: "Open M", status: "active", updatedAt: 1 },
    ],
    checklist: [
      { id: "c_done", text: "Done C", status: "done", updatedAt: 1 },
      { id: "c_open", text: "Open C", status: "pending", updatedAt: 1 },
    ],
  }));
  assert.ok(split.activeFocus.includes("Open milestones:\n- [>] m_open: Open M"));
  assert.ok(split.activeFocus.includes("Open checklist:\n- [ ] c_open: Open C"));
  assert.ok(!split.activeFocus.includes("Milestones (1/2 done):"));
  assert.ok(!split.activeFocus.includes("Checklist (1/2 done):"));

  // 4. Overview truncation cuts cleanly at word/delimiter boundaries instead of mid-word
  const longGoalWorkspace = workspaceOf({
    goal: "Establish an irrigated cultivation terrace along the southern riverbank with storage",
  });
  const tightOverview = renderWorkingContextOverview(longGoalWorkspace, {
    ...DEFAULT_WORKING_CONTEXT_LIMITS,
    maxOverviewChars: 135,
  });
  const goalLine = tightOverview.split("\n").find((l) => l.startsWith("Goal: ")) ?? "";
  assert.ok(goalLine.endsWith("..."), goalLine);
  assert.doesNotMatch(goalLine, /riverba\.\.\.|terr\.\.\.|cultiv\.\.\./, goalLine);
});

test("due agenda reminders surface in volatile focus without mutating cached body, and approach ledger renders idleWaitMs", () => {
  const base = 1_700_000_000_000;
  const openAgendas = [
    {
      id: "ag_1",
      text: "Check irrigated wheat plot",
      kind: "goal" as const,
      horizon: "later" as const,
      status: "open" as const,
      attempts: 0,
      updatedAt: base,
      checkAfterAt: base + 15 * 60_000,
    },
    {
      id: "ag_2",
      text: "Check smelter output",
      kind: "goal" as const,
      horizon: "soon" as const,
      status: "open" as const,
      attempts: 0,
      updatedAt: base,
      checkAfterAt: base + 90_000,
    },
  ];
  const stage = workspaceOf({
    horizon: "stage",
    createdAt: base,
    checklist: [{ id: "c1", text: "Mine iron", status: "active", updatedAt: base }],
  });

  // Before any reminder is due: cached body shows static check delay, volatile focus has no Due agenda line.
  const before = renderWorkingContextSplit(stage, undefined, { openAgendas, now: base + 60_000 });
  assert.ok(before.body?.includes("ag_1 [goal, later, check +15m]: Check irrigated wheat plot"), before.body);
  assert.ok(before.body?.includes("ag_2 [goal, soon, check +90s]: Check smelter output"), before.body);
  assert.ok(!before.activeFocus.includes("Due agenda:"), before.activeFocus);

  // After ag_2 is due (and ag_1 not yet): cached body stays byte-identical (KV-cache safe), volatile focus surfaces ag_2 [DUE].
  const mid = renderWorkingContextSplit(stage, undefined, { openAgendas, now: base + 150_000 });
  assert.equal(mid.body, before.body, "cached workspace body must not change when reminder becomes due");
  assert.ok(mid.activeFocus.includes("Due agenda: ag_2 [DUE] Check smelter output (+1m)"), mid.activeFocus);
  assert.ok(!mid.activeFocus.includes("ag_1 [DUE]"), mid.activeFocus);

  // No-active-workspace view also surfaces due reminders in stateSummary.
  const noStage = mergeNoActiveWorkspaceFocus({}, undefined, { openAgendas, now: base + 17 * 60_000 });
  assert.ok(noStage.stateSummary?.includes("Due agenda: ag_2 [DUE] Check smelter output (+15m); ag_1 [DUE] Check irrigated wheat plot (+2m)"), noStage.stateSummary);

  // Approach ledger renders idleWaitMs inline only when >= 60_000ms (both current approach and projectSinceLastMilestone).
  const parentProject = workspaceOf({ workspaceId: "ws_proj", horizon: "project", goal: "Main quest" });
  const withIdle = renderWorkingContextSplit(stage, undefined, {
    parentProject,
    approachLedgerFact: {
      projectWorkspaceId: "ws_proj",
      approachId: "app_1",
      closedStagesWithoutMilestone: 2,
      stagesSinceLastRetrospective: 2,
      totalOnlineMs: 40 * 60_000,
      reworkAndUpkeepOnlineMs: 10 * 60_000,
      idleWaitMs: 6 * 60_000,
      totalMovementOnlineMs: 0,
      totalKnownCommuteM: 0,
      detourCount: 0,
      setbackCount: 0,
      byGoalKind: {},
      topLosses: [],
      projectSinceLastMilestone: {
        onlineMs: 90 * 60_000,
        approachSwitches: 1,
        setbacks: 2,
        stagesInterruptedBySetback: 1,
        closedStages: 3,
        reworkOnlineMs: 20 * 60_000,
        idleWaitMs: 12 * 60_000,
      },
    },
  });
  assert.match(withIdle.activeFocus, /~6min idle wait/, withIdle.activeFocus);
  assert.match(withIdle.activeFocus, /since last milestone:.*~12min idle wait/, withIdle.activeFocus);

  // Sub-minute idleWaitMs is omitted to avoid noise.
  const subMinuteIdle = renderWorkingContextSplit(stage, undefined, {
    parentProject,
    approachLedgerFact: {
      projectWorkspaceId: "ws_proj",
      approachId: "app_1",
      closedStagesWithoutMilestone: 1,
      stagesSinceLastRetrospective: 1,
      totalOnlineMs: 10 * 60_000,
      reworkAndUpkeepOnlineMs: 0,
      idleWaitMs: 45_000,
      totalMovementOnlineMs: 0,
      totalKnownCommuteM: 0,
      detourCount: 0,
      setbackCount: 0,
      byGoalKind: {},
      topLosses: [],
    },
  });
  assert.doesNotMatch(subMinuteIdle.activeFocus, /idle wait/, subMinuteIdle.activeFocus);

  // Zero closed stages still renders Approach ledger once idleWaitMs >= 60_000ms.
  const openStageIdle = renderWorkingContextSplit(stage, undefined, {
    parentProject,
    approachLedgerFact: {
      projectWorkspaceId: "ws_proj",
      approachId: "app_1",
      closedStagesWithoutMilestone: 0,
      stagesSinceLastRetrospective: 0,
      totalOnlineMs: 0,
      reworkAndUpkeepOnlineMs: 0,
      idleWaitMs: 180_000,
      totalMovementOnlineMs: 0,
      totalKnownCommuteM: 0,
      detourCount: 0,
      setbackCount: 0,
      byGoalKind: {},
      topLosses: [],
    },
  });
  assert.match(openStageIdle.body + openStageIdle.activeFocus, /0 closed stages in current approach, ~3min idle wait/);
});

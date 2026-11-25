import assert from "node:assert/strict";
import test from "node:test";

import {
  mergeWorkingContextFocus,
  parseAssetCounts,
  parsePosition3D,
  renderWorkingContextOverview,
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

  assert.equal(parseAssetCounts("unavailable"), undefined);
  assert.equal(parseAssetCounts(""), undefined);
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

test("emits factual planning scope note only when active workspace is a multi-milestone project with >=3 unfinished checklist items", () => {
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
      true,
    ],
    [
      "done and dropped checklist items do not count toward the >=3 threshold",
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
      false,
    ],
    [
      "project with only 2 unfinished checklist items stays quiet",
      workspaceOf({
        workspaceId: "ws_proj_small",
        horizon: "project",
        milestones: twoOpenMilestones,
        checklist: threeUnfinishedChecklist.slice(0, 2),
      }),
      false,
    ],
    [
      "project with only 1 open milestone (other done/dropped) stays quiet",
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
      false,
    ],
    [
      "stage workspace with checklist never emits project scope fact",
      workspaceOf({
        workspaceId: "ws_stage_1",
        horizon: "stage",
        milestones: twoOpenMilestones,
        checklist: threeUnfinishedChecklist,
      }),
      false,
    ],
    [
      "workspace without horizon stays quiet",
      workspaceOf({
        workspaceId: "ws_unscoped",
        milestones: twoOpenMilestones,
        checklist: threeUnfinishedChecklist,
      }),
      false,
    ],
  ] as const;

  for (const [label, ws, shouldEmit] of cases) {
    const overview = renderWorkingContextOverview(ws);
    if (shouldEmit) {
      assert.match(overview, /Planning scope fact: active workspace is a multi-milestone project/, label);
      assert.match(overview, /parentWorkspaceId:"ws_proj_big"/, label);
      assert.doesNotMatch(overview, /with no focused stage child/, label);
    } else {
      assert.doesNotMatch(overview, /Planning scope fact:/, label);
    }
  }
});

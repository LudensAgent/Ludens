import assert from "node:assert/strict";
import test from "node:test";

import {
  mergeWorkingContextFocus,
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

test("bounds retained findings and keeps their evidence visible", () => {
  const text = renderWorkingContextOverview(
    workspaceOf({
      findings: Array.from({ length: 7 }, (_, index) => ({
        id: `wf_${index}`,
        statement:
          index === 2
            ? "Inferred conclusion"
            : index === 6
              ? "x".repeat(400)
              : `Conclusion ${index}`,
        kind: index === 2 ? ("inferred" as const) : ("extracted" as const),
        evidenceRefs: [`ctx-artifact:${index}`],
        createdAt: 1,
      })),
    })
  );
  assert.match(text, /- \(extracted\) Conclusion 1 \[ctx-artifact:1\]/);
  assert.match(text, /- \(inferred\) Inferred conclusion \[ctx-artifact:2\]/);
  assert.match(text, /x{300}\.\.\./);
  assert.match(text, /- \.\.\. 1 more finding/);
  assert.equal(text.includes("Conclusion 0"), false);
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

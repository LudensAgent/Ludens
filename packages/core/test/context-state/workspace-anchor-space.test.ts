import assert from "node:assert/strict";
import test from "node:test";

import { createWorkspaceTools } from "@ludensagent/core/context-state";
import {
  extractWorkspaceAnchorLocations,
  renderWorkingContextOverview,
} from "@ludensagent/core/context-state/workspace-overview.ts";
import type { WorkingContext } from "@ludensagent/core/context-state/workspace-types.ts";
import { validateToolArguments, validateToolParameterSchema } from "@ludensagent/core/tools/validation.ts";
import { testContext } from "../tools/helpers.ts";
import { createTestStore, SESSION, updateOf } from "./workspace-test-helpers.ts";

function workspaceOf(
  overrides: Partial<WorkingContext> = {}
): WorkingContext {
  return {
    workspaceId: "ws_1",
    sessionId: "ses_1",
    revision: 3,
    lifecycle: "open",
    summary: "Survey the surrounding area",
    findings: [],
    constraints: [],
    uncertainties: [],
    conflicts: [],
    pendingQueries: [],
    decisionRefs: [],
    evidenceRefs: [],
    artifactRefs: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

test("anchors persist an optional space through create, update, and reload", async () => {
  const { store, persistence } = createTestStore();
  const created = await store.create({
    sessionId: SESSION,
    anchors: [
      { label: "Portal", location: "-182,57,-239", space: "realm_b" },
      { label: "Base", location: "(1, 2, 3)" },
    ],
  });
  assert.deepEqual(created.anchors?.map(({ id, space }) => ({ id, space })), [
    { id: "anc_1", space: "realm_b" },
    { id: "anc_2", space: undefined },
  ]);

  const updated = await store.update(updateOf(created.revision, "add_space_anchor", {
    addAnchors: [{ label: "Gate", location: "x=4, y=5, z=6", space: "realm_a", note: "North gate" }],
  }));
  assert.deepEqual(updated.anchors?.map(({ id, space }) => ({ id, space })), [
    { id: "anc_1", space: "realm_b" },
    { id: "anc_2", space: undefined },
    { id: "anc_3", space: "realm_a" },
  ]);
  assert.equal(updated.anchors?.[2].note, "North gate");

  const { store: reloaded } = createTestStore({ persistence });
  assert.deepEqual((await reloaded.get(SESSION, created.workspaceId))?.anchors, updated.anchors);

  for (const [label, run] of [
    ["create empty space", () => store.create({
      sessionId: SESSION, select: false, anchors: [{ label: "A", location: "1,2,3", space: "" }],
    })],
    ["create blank space", () => store.create({
      sessionId: SESSION, select: false, anchors: [{ label: "A", location: "1,2,3", space: "   " }],
    })],
    ["create non-string space", () => store.create({
      sessionId: SESSION, select: false,
      anchors: [{ label: "A", location: "1,2,3", space: 42 as unknown as string }],
    })],
    ["update empty space", () => store.update(updateOf(updated.revision, "bad_space", {
      addAnchors: [{ label: "B", location: "1,2,3", space: "" }],
    }))],
  ] as const) {
    await assert.rejects(run(), { code: "invalid_request" }, label);
  }
});

test("workspace tool schema accepts an optional anchor space", async () => {
  const { store, limits } = createTestStore();
  const [tool] = createWorkspaceTools({ store, limits });
  const args = {
    operation: "create",
    summary: "Survey",
    anchors: [
      { label: "Portal", location: "-182,57,-239", space: "realm_b" },
      { label: "Base", location: "(1, 2, 3)" },
    ],
  };
  assert.deepEqual(validateToolArguments(tool.parameters, args), []);
  assert.deepEqual(validateToolParameterSchema(tool.parameters), []);

  const invalid = await tool.handler({
    ...args,
    anchors: [{ label: "Portal", location: "-182,57,-239", space: 42 }],
  }, { ...testContext(), sessionId: SESSION, toolCallId: "create_bad_space" });
  assert.equal(invalid.status, "failed");

  const result = await tool.handler(args, { ...testContext(), sessionId: SESSION, toolCallId: "create_space" });
  assert.equal(result.status, "completed", result.content);
  const active = await store.getActive(SESSION);
  assert.deepEqual(active?.anchors?.map(({ label, space }) => ({ label, space })), [
    { label: "Portal", space: "realm_b" },
    { label: "Base", space: undefined },
  ]);
});

test("stage closure promotes the anchor space to the parent project", async () => {
  const { store, limits } = createTestStore();
  const [tool] = createWorkspaceTools({ store, limits });
  const parent = await store.create({ sessionId: SESSION, horizon: "project", select: false });
  const stage = await store.create({
    sessionId: SESSION, horizon: "stage", parentWorkspaceId: parent.workspaceId,
    anchors: [
      { label: "Portal", location: "-182,57,-239", space: "realm_b", note: "Linking frame" },
      { label: "Base", location: "(1, 2, 3)" },
    ],
  });
  const input = { operation: "close", workspaceId: stage.workspaceId, expectedRevision: 1, promoteToParent: true };
  assert.deepEqual(validateToolArguments(tool.parameters, input), []);
  const result = await tool.handler(input, { ...testContext(), sessionId: SESSION, toolCallId: "close_space" });
  assert.equal(result.status, "completed", result.content);

  const saved = await store.get(SESSION, parent.workspaceId);
  assert.deepEqual(saved?.anchors?.map(({ label, location, space, note }) => ({ label, location, space, note })), [
    { label: "Portal", location: "-182,57,-239", space: "realm_b", note: "Linking frame" },
    { label: "Base", location: "(1, 2, 3)", space: undefined, note: undefined },
  ]);
});

test("anchor space drives rendering instead of regex-parsing bare coordinates", () => {
  const anchor = {
    id: "anc_1",
    label: "Portal",
    location: "-182,57,-239",
    space: "realm_b",
    createdAt: 1,
  };
  const stage = workspaceOf({ horizon: "stage", anchors: [anchor] });
  const position: readonly [number, number, number] = [0, 0, 0];

  for (const [label, facts, expected, forbidden] of [
    ["foreign space tags instead of measuring", { currentSpace: "realm_a", currentPosition: position }, /\[space: realm_b\]/, /\[~\d+m/],
    ["matching space measures distance", { currentSpace: "realm_b", currentPosition: position }, /\[~306m -X\/-Z, dx=-182, dy=\+57, dz=-239\]/, /\[space:/],
    ["namespace match measures distance", { currentSpace: "game:realm_b", currentPosition: position }, /\[~306m -X\/-Z, dx=-182, dy=\+57, dz=-239\]/, /\[space:/],
  ] as const) {
    const overview = renderWorkingContextOverview(stage, undefined, facts);
    assert.match(overview, expected, label);
    assert.doesNotMatch(overview, forbidden, label);
  }

  const qualified = workspaceOf({
    horizon: "stage",
    anchors: [{ ...anchor, space: "game:realm_b" }],
  });
  assert.match(
    renderWorkingContextOverview(qualified, undefined, { currentSpace: "realm_a", currentPosition: position }),
    /\[space: game:realm_b\]/,
  );

  const parentProject = workspaceOf({
    workspaceId: "ws_project",
    horizon: "project",
    anchors: [anchor],
  });
  const withParentActive = renderWorkingContextOverview(stage, undefined, {
    parentProject,
    currentSpace: "realm_a",
    currentPosition: position,
  });
  assert.doesNotMatch(withParentActive, /Project anchors:/);

  const withParentRetro = renderWorkingContextOverview(stage, undefined, {
    parentProject,
    currentSpace: "realm_a",
    currentPosition: position,
    isMacroRetrospective: true,
  });
  const projectAnchorLine = withParentRetro.split("\n").find(line => line.startsWith("Project anchors: ") || line.includes("Project anchors: "));
  assert.ok(projectAnchorLine, withParentRetro);
  assert.match(projectAnchorLine, /\[space: realm_b\]/);
  assert.doesNotMatch(projectAnchorLine, /\[~\d+m/);
});

test("extractWorkspaceAnchorLocations prefers a declared span over parsed coordinates", () => {
  const stage = workspaceOf({
    horizon: "stage",
    anchors: [
      { id: "remote", label: "Remote portal", location: "-182,57,-239", space: "realm_b", createdAt: 1 },
      { id: "remote_padded", label: "Padded portal", location: "-182,57,-239", space: "  realm_b  ", createdAt: 1 },
      { id: "local", label: "Local gate", location: "(1, 2, 3)", space: "realm_a", createdAt: 1 },
      { id: "unspaced", label: "Unspaced mark", location: "(4, 5, 6)", createdAt: 1 },
      { id: "override", label: "Parsed elsewhere", location: "realm_a @ (7, 8, 9)", space: "realm_b", createdAt: 1 },
    ],
  });

  for (const [label, options, expected] of [
    ["all spaces", undefined, ["remote", "remote_padded", "local", "unspaced", "override"]],
    ["foreign anchors excluded", { currentSpace: "realm_a" }, ["local", "unspaced"]],
    ["matching anchors included", { currentSpace: "realm_b", knownSpaces: ["realm_a", "realm_b"] }, ["remote", "remote_padded", "unspaced", "override"]],
    ["namespace matches local key", { currentSpace: "game:realm_b" }, ["remote", "remote_padded", "unspaced", "override"]],
  ] as const) {
    assert.deepEqual(
      extractWorkspaceAnchorLocations([stage], options).map(({ id }) => id),
      expected,
      label,
    );
  }

  const [padded] = extractWorkspaceAnchorLocations([stage], { currentSpace: "realm_b" })
    .filter(({ id }) => id === "remote_padded");
  assert.equal(padded?.space, "realm_b");
  assert.deepEqual(padded?.coord, [-182, 57, -239]);
});
